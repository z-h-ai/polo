/**
 * Exhaustive channel routing table for hybrid local/remote transport.
 *
 * Every RPC channel must belong to exactly one of two sets:
 * - LOCAL_ONLY: Always runs on the local Electron server, never proxied.
 * - REMOTE_ELIGIBLE: Runs on whichever server owns the workspace.
 *
 * An exhaustiveness test ensures new channels fail CI until classified.
 */

import { RPC_CHANNELS } from './channels'

// ---------------------------------------------------------------------------
// LOCAL_ONLY — fundamentally requires local OS / Electron
// ---------------------------------------------------------------------------

export const LOCAL_ONLY_CHANNELS = new Set<string>([
  // remote — local connectivity management (reaches out to remote server from local app)
  RPC_CHANNELS.remote.TEST_CONNECTION,

  // workspaces — local workspace CRUD (workspace list is local config)
  RPC_CHANNELS.workspaces.GET,
  RPC_CHANNELS.workspaces.CREATE,
  RPC_CHANNELS.workspaces.CHECK_SLUG,
  RPC_CHANNELS.workspaces.UPDATE_REMOTE,
  // POO-576/579 (review 2): the recovery-notice PULL is served by THIS
  // device's main process (the parked notice of the local workspace config
  // recovery) — there is no remote consumer, so it stays LOCAL_ONLY like the
  // rest of the workspaces group.
  RPC_CHANNELS.workspaces.RECOVERY_TAKE,

  // window — Electron window management
  RPC_CHANNELS.window.GET_WORKSPACE,
  RPC_CHANNELS.window.GET_MODE,
  RPC_CHANNELS.window.GET_LAUNCH_CONTEXT,
  RPC_CHANNELS.window.REPORT_WORKBENCH_READY,
  RPC_CHANNELS.window.OPEN_WORKSPACE,
  RPC_CHANNELS.window.OPEN_SESSION_IN_NEW_WINDOW,
  RPC_CHANNELS.window.SWITCH_WORKSPACE,
  RPC_CHANNELS.window.CLOSE,
  RPC_CHANNELS.window.CLOSE_REQUESTED,
  RPC_CHANNELS.window.CONFIRM_CLOSE,
  RPC_CHANNELS.window.CANCEL_CLOSE,
  RPC_CHANNELS.window.SET_TRAFFIC_LIGHTS,
  RPC_CHANNELS.window.FOCUS_STATE,
  RPC_CHANNELS.window.GET_FOCUS_STATE,

  // file — native file dialog
  RPC_CHANNELS.file.OPEN_DIALOG,
  // POO-304 (D8): the Office text-version extractor. The paths are the USER's
  // local files (session dir / workspace / home / tmp — never a remote
  // workspace's filesystem) and markitdown-js runs in the local runtime, so
  // this never proxies to a remote server.
  RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT,
  // POO-450 (U2): the file editor's write surface. Writes target the USER's
  // local files (session dir / workspace / project local copy / home) through
  // the trusted-side write pipeline; the renderer never holds a transfer path.
  // A remote workspace server can't resolve these paths, so they never proxy.
  RPC_CHANNELS.file.WRITE_TEXT,
  RPC_CHANNELS.file.EDIT,
  // POO-449 (U10): the legacy Office (.doc/.xls/.ppt) → modern format
  // converter. Same boundary as EXTRACT_DOCUMENT_TEXT: the path is the USER's
  // local file and the converters (LibreOffice / textutil / SheetJS) run in
  // the local runtime; products are written to THIS device's app-data
  // directory (the handler, not the renderer, owns the output path), so it
  // never proxies to a remote workspace server.
  RPC_CHANNELS.file.CONVERT_LEGACY_OFFICE,
  // file — draft hydration for user-attached paths. Paths in drafts.json were captured
  // via webUtils.getPathForFile in the renderer, so they point at the user's local machine
  // — even when the workspace itself lives on a remote server. Routing this REMOTE_ELIGIBLE
  // would send the local path to a remote filesystem that can't resolve it.
  RPC_CHANNELS.file.READ_USER_ATTACHMENT,
  // POO-330 (D1): the path-based attachment flow — describe a local file/folder
  // position and stream-copy it into the session attachment dir on the LOCAL
  // server. The source paths are the user's local-machine paths (OS drag-drop /
  // file picker), exactly like READ_USER_ATTACHMENT above: a remote workspace
  // server can't resolve them, so these never proxy.
  RPC_CHANNELS.file.DESCRIBE_ATTACHMENT,
  RPC_CHANNELS.file.STORE_ATTACHMENT_BY_PATH,

  // dialog — native folder dialog
  RPC_CHANNELS.dialog.OPEN_FOLDER,

  // auth — local auth state + native dialogs
  RPC_CHANNELS.auth.LOGOUT,
  RPC_CHANNELS.auth.SHOW_LOGOUT_CONFIRMATION,
  RPC_CHANNELS.auth.SHOW_DELETE_SESSION_CONFIRMATION,

  // shell — local OS shell (openFile/showInFolder guarded for remote)
  RPC_CHANNELS.shell.OPEN_URL,
  RPC_CHANNELS.shell.OPEN_FILE,
  RPC_CHANNELS.shell.SHOW_IN_FOLDER,

  // skills — local filesystem actions (guarded for remote)
  RPC_CHANNELS.skills.OPEN_EDITOR,
  RPC_CHANNELS.skills.OPEN_FINDER,
  // skills — local enablement store is account × local-workspace scoped; remote
  // workspaces get no toggle at all (POO-106 S1, K3).
  RPC_CHANNELS.skills.LIST_MANAGED,
  RPC_CHANNELS.skills.SET_MANAGED_ENABLEMENT,
  // skills — unfiltered management inventory of the local workspace; remote
  // workspaces resolve no local rows and the panel falls back to GET (POO-106 S1).
  RPC_CHANNELS.skills.GET_UNFILTERED,

  // pc — Enterprise Project Context (POO-196). Like the KB, this is a device
  // local service domain: asset bytes stream between the local filesystem and
  // object storage over short-lived admin-granted URLs, credentials ride the
  // device's trusted Admin session, and no transfer URL ever crosses the RPC
  // boundary — so every pc channel stays local.
  RPC_CHANNELS.projectContext.LIST_CAPABILITIES,
  RPC_CHANNELS.projectContext.GET_SUMMARY,
  RPC_CHANNELS.projectContext.LIST_ASSETS,
  RPC_CHANNELS.projectContext.GET_ASSET,
  RPC_CHANNELS.projectContext.UPLOAD_FILE,
  // POO-385 upload engine — streamed size+sha256 over the LOCAL file and
  // the abort handle for the local byte stream; never workspace-routable.
  // UPLOAD_PROGRESS is the throttled server→client push of that same local
  // byte stream (per-client targeted, never a routed RPC).
  RPC_CHANNELS.projectContext.PREPARE_UPLOAD,
  RPC_CHANNELS.projectContext.UPLOAD_PROGRESS,
  RPC_CHANNELS.projectContext.CANCEL_UPLOAD,
  RPC_CHANNELS.projectContext.UPDATE_ASSET,
  RPC_CHANNELS.projectContext.SET_CONFIRMED,
  RPC_CHANNELS.projectContext.SET_PINNED,
  RPC_CHANNELS.projectContext.TRASH_ASSET,
  RPC_CHANNELS.projectContext.RESTORE_ASSET,
  RPC_CHANNELS.projectContext.DOWNLOAD_ASSET,
  RPC_CHANNELS.projectContext.READ_ASSET,
  RPC_CHANNELS.projectContext.GET_PREVIEW_URL,
  RPC_CHANNELS.projectContext.SEARCH_ASSETS,
  RPC_CHANNELS.projectContext.REBUILD,
  // POO-215 U5 — single-asset index retry, sibling of REBUILD (local pipeline
  // rerun); was shipped unclassified and only surfaced by the exhaustiveness
  // test after POO-253 touched this file.
  RPC_CHANNELS.projectContext.INDEX_RETRY,

  // POO-210 batch upload staging — reads/writes only local disk (staging tmp
  // + the picked folder), so it can never serve a remote session.
  RPC_CHANNELS.projectContext.STAGE_ZIP_BATCH,
  RPC_CHANNELS.projectContext.SCAN_FOLDER,
  RPC_CHANNELS.projectContext.STAGE_CLEANUP,

  // POO-261 C2 — fact sources, entry family, facts page and digest. Same
  // boundary as the rest of the pc block: every call rides the device's
  // trusted Admin session through the local server-core adapter; nothing
  // here is workspace-routable.
  RPC_CHANNELS.projectContext.LIST_ASSET_VERSIONS,
  RPC_CHANNELS.projectContext.LIST_FACTS,
  RPC_CHANNELS.projectContext.CREATE_ENTRY,
  RPC_CHANNELS.projectContext.GET_ENTRY,
  RPC_CHANNELS.projectContext.UPDATE_ENTRY,
  RPC_CHANNELS.projectContext.DELETE_ENTRY,
  RPC_CHANNELS.projectContext.LIST_ENTRY_VERSIONS,
  RPC_CHANNELS.projectContext.GET_ENTRY_VERSION,
  RPC_CHANNELS.projectContext.RESTORE_ENTRY_VERSION,
  RPC_CHANNELS.projectContext.ARCHIVE_ENTRY,
  RPC_CHANNELS.projectContext.UNARCHIVE_ENTRY,
  RPC_CHANNELS.projectContext.RESTORE_ENTRY,
  RPC_CHANNELS.projectContext.RELATED_ENTRIES,
  RPC_CHANNELS.projectContext.GET_DIGEST,

  // POO-261 C6 — fetch-to-local project folder. Writes THIS device's disk
  // under ~/Polo/项目文件/ through the trusted Admin session; the renderer
  // never supplies a path component, so it can never be workspace-routable.
  RPC_CHANNELS.projectContext.FETCH_PROJECT_FILE,

  // POO-450 U3 — the asset edit lease commands (acquire/renew/release). The
  // lease state is per-device: it rides THIS device's trusted Admin session
  // and the structured downgrade outcome drives THIS device's editor UI, so
  // like the rest of the pc block it can never be workspace-routable.
  RPC_CHANNELS.projectContext.EDIT_LEASE,

  // POO-332 — chat-side transfer controls (upload_project_files jobs). The
  // job table lives in THIS process's memory (chat-transfer-registry.ts) and
  // the abort controller fires here; a remote server cannot reach either, so
  // both channels are accept-and-return LOCAL_ONLY.
  RPC_CHANNELS.chatTransfer.CANCEL,
  RPC_CHANNELS.chatTransfer.RETRY,

  // pskill — Enterprise Project Skills (POO-253). Every channel runs on the
  // local Electron main/server side through the device's trusted Admin session;
  // local import/export and personal-skill picker read/write local OS disk and
  // credentials never cross the IPC boundary.
  RPC_CHANNELS.projectSkills.LIST,
  // POO-306 D2: the callable-skill read loads through the device's trusted
  // Admin session inside the local server — nothing here is workspace-routable.
  RPC_CHANNELS.projectSkills.LIST_CALLABLE,
  RPC_CHANNELS.projectSkills.GET_SOURCE,
  RPC_CHANNELS.projectSkills.GET_FILES,
  RPC_CHANNELS.projectSkills.CREATE,
  RPC_CHANNELS.projectSkills.UPDATE,
  RPC_CHANNELS.projectSkills.DELETE,
  RPC_CHANNELS.projectSkills.SET_ENABLEMENT,
  RPC_CHANNELS.projectSkills.EXPORT,
  RPC_CHANNELS.projectSkills.EXPORT_ALL,
  RPC_CHANNELS.projectSkills.IMPORT_FROM_LOCAL,
  RPC_CHANNELS.projectSkills.LIST_PERSONAL_SKILLS,
  RPC_CHANNELS.projectSkills.IMPORT_FROM_PERSONAL_SKILLS,
  RPC_CHANNELS.projectSkills.DRAFT_PROPOSED,
  // POO-253 v2 collaborative editing — local working copies live on this
  // machine's disk and every version/proposal call rides the device's trusted
  // Admin session; nothing here is workspace-routable.
  RPC_CHANNELS.projectSkills.GET_LOCAL_STATE,
  RPC_CHANNELS.projectSkills.SUBMIT_LOCAL_COPY,
  RPC_CHANNELS.projectSkills.DISCARD_LOCAL_CHANGES,
  RPC_CHANNELS.projectSkills.LIST_VERSIONS,
  RPC_CHANNELS.projectSkills.ROLLBACK_VERSION,
  RPC_CHANNELS.projectSkills.LIST_PROPOSALS,
  RPC_CHANNELS.projectSkills.GET_PROPOSAL_FILES,
  RPC_CHANNELS.projectSkills.DECIDE_PROPOSAL,
  RPC_CHANNELS.projectSkills.COPY_SPACE_SKILL,

  // pprompt — Enterprise Project Prompts (POO-305). Every channel runs on the
  // local Electron main/server side through the device's trusted Admin session
  // (same boundary as the pskill block); nothing here is workspace-routable.
  // DRAFT_PROPOSED is the ephemeral draft push from propose_project_prompt.
  RPC_CHANNELS.projectPrompts.LIST,
  RPC_CHANNELS.projectPrompts.CREATE,
  RPC_CHANNELS.projectPrompts.UPDATE,
  RPC_CHANNELS.projectPrompts.DELETE,
  RPC_CHANNELS.projectPrompts.SUBMIT_PROPOSAL,
  RPC_CHANNELS.projectPrompts.LIST_PROPOSALS,
  RPC_CHANNELS.projectPrompts.DECIDE_PROPOSAL,
  RPC_CHANNELS.projectPrompts.DRAFT_PROPOSED,

  // pm — Project members & projects (POO-205). POO-196's enterprise creation
  // and targeted invitation channels are RETIRED (organizations come from the
  // admin console; project members are picked from the organization roster).
  // The remaining account-scoped R3 list read acts through the device's
  // trusted Admin session; there is no remote consumer, so it stays local.
  // The new project/member/colleague channels register alongside (pm block).
  RPC_CHANNELS.projectMembers.LIST_PRODUCT_SPACES_R3,
  RPC_CHANNELS.projectMembers.LIST_PROJECTS,
  // POO-537 (POL-397 archive slice): the archive/restore writes and the
  // archived-list read are LOCAL_ONLY like the rest of the pm namespace —
  // the committed-space fence is local runtime state, and the archived
  // answer's contractVersion literal is the renderer's capability probe.
  RPC_CHANNELS.projectMembers.ARCHIVE_PROJECT,
  RPC_CHANNELS.projectMembers.RESTORE_PROJECT,
  RPC_CHANNELS.projectMembers.LIST_ARCHIVED_PROJECTS,
  RPC_CHANNELS.projectMembers.CREATE_PROJECT,
  RPC_CHANNELS.projectMembers.UPDATE_PROJECT,
  RPC_CHANNELS.projectMembers.LIST_PROJECT_MEMBERS,
  RPC_CHANNELS.projectMembers.ADD_PROJECT_MEMBERS,
  RPC_CHANNELS.projectMembers.UPDATE_PROJECT_MEMBER,
  RPC_CHANNELS.projectMembers.REMOVE_PROJECT_MEMBER,
  RPC_CHANNELS.projectMembers.LIST_ORGANIZATION_COLLEAGUES,
  // POO-240: the first-entry default-project command joins the pm block —
  // the device-local marker read-modify-write, the main-only diag-log event
  // and the committed-fence list gate all live on this machine.
  RPC_CHANNELS.projectMembers.ENSURE_DEFAULT_PROJECT,

  // myapps — Member apps (POO-205, Q7/Q11). Per-space "我的应用" with
  // publish/withdraw into the committed space; every channel acts through the
  // device's trusted Admin session and re-proves the committed fence.
  RPC_CHANNELS.myApps.LIST,
  RPC_CHANNELS.myApps.CREATE,
  RPC_CHANNELS.myApps.PUBLISH,
  RPC_CHANNELS.myApps.WITHDRAW,
  RPC_CHANNELS.myApps.DELETE,

  // system — local OS info
  RPC_CHANNELS.system.VERSIONS,
  RPC_CHANNELS.system.HOME_DIR,
  RPC_CHANNELS.system.IS_DEBUG_MODE,

  // theme — app/OS-level preferences, not workspace content
  RPC_CHANNELS.theme.GET_SYSTEM_PREFERENCE,
  RPC_CHANNELS.theme.SYSTEM_CHANGED,
  RPC_CHANNELS.theme.APP_CHANGED,
  RPC_CHANNELS.theme.GET_APP,
  RPC_CHANNELS.theme.GET_PRESETS,
  RPC_CHANNELS.theme.LOAD_PRESET,
  RPC_CHANNELS.theme.GET_COLOR_THEME,
  RPC_CHANNELS.theme.SET_COLOR_THEME,
  RPC_CHANNELS.theme.BROADCAST_PREFERENCES,
  RPC_CHANNELS.theme.PREFERENCES_CHANGED,
  RPC_CHANNELS.theme.GET_WORKSPACE_COLOR_THEME,
  RPC_CHANNELS.theme.SET_WORKSPACE_COLOR_THEME,
  RPC_CHANNELS.theme.GET_ALL_WORKSPACE_THEMES,
  RPC_CHANNELS.theme.BROADCAST_WORKSPACE_THEME,
  RPC_CHANNELS.theme.WORKSPACE_THEME_CHANGED,

  // update — local auto-update
  RPC_CHANNELS.update.CHECK,
  RPC_CHANNELS.update.GET_INFO,
  RPC_CHANNELS.update.INSTALL,
  RPC_CHANNELS.update.DISMISS,
  RPC_CHANNELS.update.GET_DISMISSED,
  RPC_CHANNELS.update.AVAILABLE,
  RPC_CHANNELS.update.DOWNLOAD_PROGRESS,
  // POO-391 U6: auto-update toggle reads/writes and the manual download —
  // this device's updater state, never workspace-proxied.
  RPC_CHANNELS.update.GET_AUTO_UPDATE_ENABLED,
  RPC_CHANNELS.update.SET_AUTO_UPDATE_ENABLED,
  RPC_CHANNELS.update.DOWNLOAD,

  // releaseNotes — local app info
  RPC_CHANNELS.releaseNotes.GET,
  RPC_CHANNELS.releaseNotes.GET_LATEST_VERSION,

  // badge — local dock badge
  RPC_CHANNELS.badge.REFRESH,
  RPC_CHANNELS.badge.SET_ICON,
  RPC_CHANNELS.badge.DRAW,
  RPC_CHANNELS.badge.DRAW_WINDOWS,

  // menu — local menu events
  RPC_CHANNELS.menu.NEW_CHAT,
  // POO-392 U4: the native Close Tab leaf — it closes the ACTIVE tab of the
  // receiving window (a purely local window matter), same scope as its
  // siblings here.
  RPC_CHANNELS.menu.CLOSE_TAB,
  RPC_CHANNELS.menu.NEW_WINDOW,
  // menu — main→renderer failure broadcast for new-window requests the main
  // process initiated (native menu / webview shortcut); local window matter.
  RPC_CHANNELS.menu.NEW_WINDOW_FAILED,
  RPC_CHANNELS.menu.OPEN_SETTINGS,
  RPC_CHANNELS.menu.KEYBOARD_SHORTCUTS,
  RPC_CHANNELS.menu.TOGGLE_SESSION_LIST,
  RPC_CHANNELS.menu.TOGGLE_SIDEBAR,
  RPC_CHANNELS.menu.QUIT,
  RPC_CHANNELS.menu.MINIMIZE,
  RPC_CHANNELS.menu.MAXIMIZE,
  RPC_CHANNELS.menu.ZOOM_IN,
  RPC_CHANNELS.menu.ZOOM_OUT,
  RPC_CHANNELS.menu.ZOOM_RESET,
  RPC_CHANNELS.menu.TOGGLE_DEV_TOOLS,
  RPC_CHANNELS.menu.UNDO,
  RPC_CHANNELS.menu.REDO,
  RPC_CHANNELS.menu.CUT,
  RPC_CHANNELS.menu.COPY,
  RPC_CHANNELS.menu.PASTE,
  RPC_CHANNELS.menu.SELECT_ALL,

  // uiZoom — POO-391 U4: the persisted UI zoom truth lives in THIS Electron
  // main process (window zoomLevel clamp + config.json write + per-window
  // application). A remote workspace server can't reach any of it.
  RPC_CHANNELS.uiZoom.GET,
  RPC_CHANNELS.uiZoom.SET,
  RPC_CHANNELS.uiZoom.CHANGED,

  // deeplink — local deep link handling
  RPC_CHANNELS.deeplink.NAVIGATE,
  RPC_CHANNELS.deeplink.ACTION_RESULT,

  // tab browser — local app hub configuration
  RPC_CHANNELS.tabBrowser.GET_APPS,
  RPC_CHANNELS.tabBrowser.SAVE_APPS,

  // sub-agents — POO-612 (C5a) 设置页自建子智能体 RPC：设备级文件
  // （~/.polo-ai/user-sub-agents.json）与生效官方清单都在本机，登出窗口照
  // 读、handler 不做 scope 推导（POO-583 Q21＝A）——没有远程消费者，永不
  // 代理到工作区服务器。
  RPC_CHANNELS.subAgents.LIST,
  RPC_CHANNELS.subAgents.SAVE,
  RPC_CHANNELS.subAgents.SET_ENABLED,
  RPC_CHANNELS.subAgents.DELETE,

  // payment center — POO-259 「积分与用量」embedded tab: entry resolution reads
  // the payment partition's `organization_session` cookie and the theme switch
  // writes the `polo_theme` cookie, both against this device's Electron
  // session — the partition cookies never leave the local machine, so these
  // must never be proxied to a workspace server.
  RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY,
  RPC_CHANNELS.paymentCenter.SET_THEME,

  // connectors — POO-486 U0 「连接器」market: instance state lives in the
  // device-local store (~/.polo-ai/connectors/{accountId}.json) and the
  // scope is derived Main-side from trusted state per call, so these never
  // proxy to a workspace server (U2+ connect flows stay local too).
  RPC_CHANNELS.connectors.GET,
  RPC_CHANNELS.connectors.CONNECT,
  RPC_CHANNELS.connectors.DISCONNECT,
  RPC_CHANNELS.connectors.CLAIM_CODE,
  RPC_CHANNELS.connectors.CHANGED,
  // POO-635 card B: the 应用连接 (tool connector) RPC family. Credentials
  // land in THIS device's encrypted credential store, the oauth sub-flow's
  // callback server binds a localhost port and the probe hits the real
  // endpoint from the local runtime — nothing here is workspace-routable.
  RPC_CHANNELS.connectors.CONNECT_TOOL,
  RPC_CHANNELS.connectors.START_TOOL_OAUTH,
  RPC_CHANNELS.connectors.CANCEL_TOOL_OAUTH,

  // genui — canvas app pin audit writes the local session directory; card
  // registration feeds the Main-owned UiCardRegistry (POO-103); the publish
  // packaging reads session-local bundle bytes (POO-104) — all of it stays on
  // this device, the upload itself goes through the admin channel separately.
  RPC_CHANNELS.genui.AUDIT_APP_PIN,
  RPC_CHANNELS.genui.REGISTER_UI_CARD,
  RPC_CHANNELS.genui.UNREGISTER_UI_CARD,
  RPC_CHANNELS.genui.PUBLISH_APP_AS_ARTIFACT,

  // localApps — downloaded bundles and processes live on this device
  RPC_CHANNELS.localApps.GET_HOST_INFO,
  RPC_CHANNELS.localApps.INSTALL,
  RPC_CHANNELS.localApps.INSTALL_PRODUCT_SPACE_BUNDLE,
  RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_INSTALL_STATES,
  RPC_CHANNELS.localApps.GET_PRODUCT_SPACE_WITHDRAWN_INSTALL_STATES,
  RPC_CHANNELS.localApps.UNINSTALL_PRODUCT_SPACE_BUNDLE,
  RPC_CHANNELS.localApps.CANCEL_INSTALL,
  RPC_CHANNELS.localApps.START,
  RPC_CHANNELS.localApps.STOP,
  RPC_CHANNELS.localApps.RESTART,
  RPC_CHANNELS.localApps.UNINSTALL,
  RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE,
  RPC_CHANNELS.localApps.GET_INSTALLED_APPS,
  RPC_CHANNELS.localApps.GET_RUNTIME_STATUS,
  RPC_CHANNELS.localApps.GET_RUNTIME_STATUSES,
  RPC_CHANNELS.localApps.RESOLVE_REMOTE_URL,
  RPC_CHANNELS.localApps.GET_LOGS,

  // notification — local OS notifications
  RPC_CHANNELS.notification.SHOW,
  RPC_CHANNELS.notification.NAVIGATE,
  // POO-468: the in-app nudge push and the display-name registry are the
  // local reminder pipeline — pushed/served by THIS machine's main process.
  RPC_CHANNELS.notification.NUDGE,
  RPC_CHANNELS.sessions.REGISTER_DISPLAY_NAMES,
  RPC_CHANNELS.notification.GET_ENABLED,
  RPC_CHANNELS.notification.SET_ENABLED,
  // POO-391 U2: sound toggle and device support live in this device's config /
  // OS — the settings page reads them locally.
  RPC_CHANNELS.notification.GET_SOUND_ENABLED,
  RPC_CHANNELS.notification.SET_SOUND_ENABLED,
  RPC_CHANNELS.notification.GET_SUPPORT,

  // errorReporting — the "send error reports" toggle lives in this device's
  // config and gates this device's reporting transport (POO-222 K4).
  RPC_CHANNELS.errorReporting.GET_ENABLED,
  RPC_CHANNELS.errorReporting.SET_ENABLED,

  // input — local input preferences
  RPC_CHANNELS.input.GET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.SET_AUTO_CAPITALISATION,
  RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY,
  RPC_CHANNELS.input.GET_SPELL_CHECK,
  RPC_CHANNELS.input.SET_SPELL_CHECK,
  // POO-391 U3: the write handlers broadcast the freshest triple to every
  // window of THIS device (pushes never route to a workspace server).
  RPC_CHANNELS.input.CHANGED,

  // power — local power management
  RPC_CHANNELS.power.GET_KEEP_AWAKE,
  RPC_CHANNELS.power.SET_KEEP_AWAKE,

  // launchAtLogin — POO-391 U5: the OS login-item registry of THIS device
  // (macOS/Windows packaged builds only); never a workspace-server concern.
  RPC_CHANNELS.launchAtLogin.GET,
  RPC_CHANNELS.launchAtLogin.SET,

  // appearance — local UI preferences
  RPC_CHANNELS.appearance.GET_RICH_TOOL_DESCRIPTIONS,
  RPC_CHANNELS.appearance.SET_RICH_TOOL_DESCRIPTIONS,

  // caching — prompt cache and context settings
  RPC_CHANNELS.caching.GET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.SET_EXTENDED_PROMPT_CACHE,
  RPC_CHANNELS.caching.GET_ENABLE_1M_CONTEXT,
  RPC_CHANNELS.caching.SET_ENABLE_1M_CONTEXT,

  // rtk — token-optimization opt-in
  RPC_CHANNELS.rtk.GET_ENABLED,
  RPC_CHANNELS.rtk.SET_ENABLED,
  RPC_CHANNELS.rtk.GET_STATUS,
  RPC_CHANNELS.rtk.GET_GAIN,

  // tools — local tool settings
  RPC_CHANNELS.tools.GET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.SET_BROWSER_TOOL_ENABLED,
  RPC_CHANNELS.tools.GET_GENERATIVE_UI_INLINE_ENABLED,
  RPC_CHANNELS.tools.SET_GENERATIVE_UI_INLINE_ENABLED,
  RPC_CHANNELS.tools.GET_GENERATIVE_UI_CANVAS_ENABLED,
  RPC_CHANNELS.tools.SET_GENERATIVE_UI_CANVAS_ENABLED,
  // POO-391 U3: reads the cached /api/capabilities remote-disable bits held
  // in THIS device's process (module state, not the workspace server).
  RPC_CHANNELS.tools.GET_CAPABILITY_GATES,

  // browserPane — Electron BrowserView
  RPC_CHANNELS.browserPane.CREATE,
  RPC_CHANNELS.browserPane.DESTROY,
  RPC_CHANNELS.browserPane.LIST,
  RPC_CHANNELS.browserPane.NAVIGATE,
  RPC_CHANNELS.browserPane.GO_BACK,
  RPC_CHANNELS.browserPane.GO_FORWARD,
  RPC_CHANNELS.browserPane.RELOAD,
  RPC_CHANNELS.browserPane.STOP,
  RPC_CHANNELS.browserPane.FOCUS,
  RPC_CHANNELS.browserPane.SNAPSHOT,
  RPC_CHANNELS.browserPane.CLICK,
  RPC_CHANNELS.browserPane.FILL,
  RPC_CHANNELS.browserPane.SELECT,
  RPC_CHANNELS.browserPane.SCREENSHOT,
  RPC_CHANNELS.browserPane.EVALUATE,
  RPC_CHANNELS.browserPane.SCROLL,
  RPC_CHANNELS.browserPane.LAUNCH,
  RPC_CHANNELS.browserPane.STATE_CHANGED,
  RPC_CHANNELS.browserPane.REMOVED,
  RPC_CHANNELS.browserPane.INTERACTED,
  RPC_CHANNELS.browserPane.OPEN_REQUESTED,
  // POO-135 — sidebar embed/popup transitions and element picking (all local
  // window/view operations; the embed host is the sender's own BrowserWindow)
  RPC_CHANNELS.browserPane.EMBED,
  RPC_CHANNELS.browserPane.DETACH_TO_POPUP,
  RPC_CHANNELS.browserPane.SET_EMBED_BOUNDS,
  RPC_CHANNELS.browserPane.UNEMBED,
  // POO-198 — sidebar native views yield to window DOM (local view operation)
  RPC_CHANNELS.browserPane.SET_EMBED_OCCLUSION,
  RPC_CHANNELS.browserPane.SET_ELEMENT_PICKING,
  RPC_CHANNELS.browserPane.ELEMENT_PICKER_EVENT,
  // product-closure U12/U11 additions that predate this table's coverage of
  // them: logout/teardown destroys every local instance and partition data,
  // and the terminal download outcome is a Main→renderer toast push — both
  // are local window/view operations like the rest of browserPane.
  RPC_CHANNELS.browserPane.DESTROY_ALL,
  RPC_CHANNELS.browserPane.DOWNLOAD_EVENT,
  // POO-265 U7: page search on the embedded page view is a local window op.
  RPC_CHANNELS.browserPane.FIND_IN_PAGE,
  RPC_CHANNELS.browserPane.STOP_FIND_IN_PAGE,
  RPC_CHANNELS.browserPane.FIND_RESULT,

  // browserArea — POO-265 U2: the area truth lives in THIS desktop's main
  // process (tabs, order, active tab, collapsed, recently-closed). Nothing
  // here is workspace-server routable, same as browserPane / canvasPane.
  RPC_CHANNELS.browserArea.LIST,
  RPC_CHANNELS.browserArea.OPEN_URL,
  RPC_CHANNELS.browserArea.OPEN_NEW_TAB,
  RPC_CHANNELS.browserArea.ACTIVATE_TAB,
  RPC_CHANNELS.browserArea.CLOSE_TAB,
  RPC_CHANNELS.browserArea.RESTORE_CLOSED_TAB,
  RPC_CHANNELS.browserArea.MOVE_TAB,
  RPC_CHANNELS.browserArea.SET_COLLAPSED,
  RPC_CHANNELS.browserArea.SET_ACTIVE_SESSION,
  RPC_CHANNELS.browserArea.SET_AREA_FOCUS,
  RPC_CHANNELS.browserArea.SET_CONTROL_SUPPORTED,
  // POO-265 U6: the independent-window carrier is a local window operation.
  RPC_CHANNELS.browserArea.POP_OUT,
  RPC_CHANNELS.browserArea.RETURN_TO_SIDEBAR,
  RPC_CHANNELS.browserArea.FOCUS_POPOUT,
  // POO-265 U8: file tabs open Main-side (polo-file: session); the fallback
  // broadcast mirrors the same local truth.
  RPC_CHANNELS.browserArea.OPEN_FILE,
  // POO-265 U5: canvas tab open + pin forward — area truth is local.
  RPC_CHANNELS.browserArea.OPEN_CANVAS_TAB,
  RPC_CHANNELS.browserArea.PIN_CANVAS_TAB,
  // POO-265 U7: shortcut-driven renderer nudges are local window surfaces.
  RPC_CHANNELS.browserArea.FIND_REQUESTED,
  RPC_CHANNELS.browserArea.FOCUS_ADDRESS,
  // POO-585 (plan §2.4): the viewer zoom nudge is the same local surface.
  RPC_CHANNELS.browserArea.ZOOM_REQUESTED,
  RPC_CHANNELS.browserArea.STATE_CHANGED,
  RPC_CHANNELS.browserArea.REMOVED,
  RPC_CHANNELS.browserArea.FLASH_TAB,
  RPC_CHANNELS.browserArea.FILE_FALLBACK,

  // canvasPane — POO-135 验收修复 (SB-CANVAS-OUT): the canvas popup BrowserWindow
  // is local to this desktop; nothing here is workspace-server routable
  RPC_CHANNELS.canvasPane.EMBED,
  RPC_CHANNELS.canvasPane.UNEMBED,
  // POO-198 — sidebar native views yield to window DOM (local view operation)
  RPC_CHANNELS.canvasPane.SET_EMBED_OCCLUSION,
  RPC_CHANNELS.canvasPane.HIDE,
  RPC_CHANNELS.canvasPane.DESTROY,
  RPC_CHANNELS.canvasPane.RELEASE,
  RPC_CHANNELS.canvasPane.DETACH_TO_POPUP,
  RPC_CHANNELS.canvasPane.ATTACH_FROM_POPUP,
  RPC_CHANNELS.canvasPane.FOCUS,
  // POO-341 — one app's carrier reload (local view operation)
  RPC_CHANNELS.canvasPane.RELOAD,
  RPC_CHANNELS.canvasPane.STATE_CHANGED,

  // gitbash — Windows-specific local
  RPC_CHANNELS.gitbash.CHECK,
  RPC_CHANNELS.gitbash.BROWSE,
  RPC_CHANNELS.gitbash.SET_PATH,

  // debug — local debug logging
  RPC_CHANNELS.debug.LOG,

  // onboarding — local auth setup flow
  RPC_CHANNELS.onboarding.GET_AUTH_STATE,
  RPC_CHANNELS.onboarding.VALIDATE_MCP,
  RPC_CHANNELS.onboarding.START_MCP_OAUTH,
  RPC_CHANNELS.onboarding.DEFER_SETUP,
  RPC_CHANNELS.settings.GET_NETWORK_PROXY,
  RPC_CHANNELS.settings.SET_NETWORK_PROXY,
  // POO-391 U5: restore-default-settings deletes keys in THIS device's
  // config.json and runs Electron-only side effects (proxy session, login
  // item, UI zoom) — local by construction.
  RPC_CHANNELS.settings.RESET_DEFAULTS,

  // server config — local embedded server settings
  RPC_CHANNELS.settings.GET_SERVER_CONFIG,
  RPC_CHANNELS.settings.SET_SERVER_CONFIG,
  RPC_CHANNELS.settings.GET_SERVER_STATUS,

  // admin — local admin credentials and local connection sync
  RPC_CHANNELS.admin.LOGIN,
  RPC_CHANNELS.admin.GET_AUTH_CONFIG,
  RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG,
  RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE,
  RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE,
  RPC_CHANNELS.admin.SET_PASSWORD,
  RPC_CHANNELS.admin.VALIDATE,
  RPC_CHANNELS.admin.LOGOUT,
  RPC_CHANNELS.admin.GET_STATUS,
  RPC_CHANNELS.admin.SYNC_CONNECTIONS,
  RPC_CHANNELS.admin.SYNC_APP_CATALOG,
  RPC_CHANNELS.admin.LIST_ORGANIZATIONS,
  RPC_CHANNELS.admin.LIST_PRODUCT_SPACES,
  RPC_CHANNELS.admin.CREATE_ORGANIZATION,
  RPC_CHANNELS.admin.PREVIEW_ORGANIZATION_JOIN,
  RPC_CHANNELS.admin.ACCEPT_ORGANIZATION_JOIN,
  RPC_CHANNELS.admin.LIST_ORGANIZATION_MEMBERS,
  RPC_CHANNELS.admin.LIST_ORGANIZATION_INVITATIONS,
  RPC_CHANNELS.admin.CREATE_ORGANIZATION_INVITATION,
  RPC_CHANNELS.admin.CANCEL_ORGANIZATION_INVITATION,
  RPC_CHANNELS.admin.CREATE_ORGANIZATION_JOIN_LINK,
  RPC_CHANNELS.admin.REVOKE_ORGANIZATION_JOIN_LINK,
  RPC_CHANNELS.admin.UPDATE_ORGANIZATION_MEMBER,
  RPC_CHANNELS.admin.REMOVE_ORGANIZATION_MEMBER,
  RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT_CAPABILITIES,
  RPC_CHANNELS.admin.LIST_CREATOR_ARTIFACTS,
  RPC_CHANNELS.admin.GET_CREATOR_ARTIFACT,
  RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT,
  RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_DRAFT,
  RPC_CHANNELS.admin.CREATE_CREATOR_ARTIFACT_VERSION,
  RPC_CHANNELS.admin.CREATE_CREATOR_SKILL_UPLOAD_GRANT,
  RPC_CHANNELS.admin.COMPLETE_CREATOR_SKILL_UPLOAD,
  RPC_CHANNELS.admin.PUBLISH_CREATOR_ARTIFACT_VERSION,
  RPC_CHANNELS.admin.DELETE_CREATOR_ARTIFACT_VERSION_DRAFT,
  RPC_CHANNELS.admin.SET_CREATOR_ARTIFACT_ARCHIVED,
  RPC_CHANNELS.admin.REVOKE_CREATOR_ARTIFACT_VERSION,
  RPC_CHANNELS.admin.GET_CREATOR_SKILL_DOWNLOAD_GRANT,
  RPC_CHANNELS.admin.GET_CREATOR_SKILL_SAFETY_STATUS,
  // Creator publication consumes local File bytes and local authenticated
  // credentials; it must never be proxied to a workspace server.
  RPC_CHANNELS.admin.PUBLISH_CREATOR_APP,
  // Payment handoff resolves on the local trusted Admin session.
  RPC_CHANNELS.admin.PAYMENT_HANDOFF,
  // The billing refresh is a preflight read bound to the device's own trusted
  // Admin session; it must never be proxied to a workspace server.
  RPC_CHANNELS.admin.REFRESH_BILLING,
  // POO-326: admin-entries gates and the console handoff ticket resolve on
  // the device's own trusted Admin session (same boundary as the payment
  // handoff); the handoff ticket must never cross a workspace server.
  RPC_CHANNELS.admin.LIST_ADMIN_ENTRIES,
  RPC_CHANNELS.admin.CONSOLE_HANDOFF,
  // POO-338: the browser-login flow rides this device's own admin origin —
  // its two secrets and the minted tokens must never cross a workspace server.
  RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT,
  RPC_CHANNELS.admin.DESKTOP_LOGIN_POLL,
  // POO-487: self identity — every call derives its subject from the device's
  // own trusted Admin session (avatar bytes included); never proxied.
  RPC_CHANNELS.admin.GET_ME_PROFILE,
  RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE,
  RPC_CHANNELS.admin.UPDATE_ME_PROFILE,
  RPC_CHANNELS.admin.UPLOAD_MY_AVATAR,
  RPC_CHANNELS.admin.DELETE_MY_AVATAR,
  RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME,
  // POO-225: backs up and rebuilds the device's own unreadable credential
  // file under the local write lock; never proxied to a workspace server
  // (unlike credentials.HEALTH_CHECK, which is remote-eligible).
  RPC_CHANNELS.credentials.BACKUP_AND_RESET,
  // POO-225: the login page decides whether to offer the reset above from
  // the device's own file, not from a workspace server's store.
  RPC_CHANNELS.credentials.INSPECT_STORE,
  // POO-226: the feedback package and the diagnostics page describe this
  // device — its log tail, its failure ring, its credential file and its
  // own admin token — and the log folder lives on this machine; never proxied
  // to a workspace server.
  RPC_CHANNELS.support.PREVIEW_REPORT,
  RPC_CHANNELS.support.SUBMIT_REPORT,
  RPC_CHANNELS.support.DIAGNOSTICS_INFO,
  RPC_CHANNELS.support.OPEN_DIAG_LOG_FOLDER,

  // memberCircles — member-side circle reads run on the device's trusted
  // Admin session (same trust boundary as admin.*); never workspace-proxied.
  RPC_CHANNELS.memberCircles.LIST,
  RPC_CHANNELS.memberCircles.LIST_MEMBERSHIPS,
  RPC_CHANNELS.memberCircles.PREVIEW_RENEWAL,
  RPC_CHANNELS.memberCircles.LEAVE,
  RPC_CHANNELS.memberCircles.GET_ORDER,
  RPC_CHANNELS.memberCircles.GET_CHECKOUT_RESULT,
  RPC_CHANNELS.memberCircles.GET_UPDATES,
  RPC_CHANNELS.memberCircles.GET_PROFILE,
  RPC_CHANNELS.memberCircles.GET_SUPPORT,

  // circleReturn — the F1 web→desktop return candidate lives in the Electron
  // Main process next to the deep-link parser and the trusted account mirror;
  // like memberCircles it must never be workspace-proxied. CANDIDATE is a
  // push-only channel (Main → renderer), classified for routing coverage.
  RPC_CHANNELS.circleReturn.GET_PENDING,
  RPC_CHANNELS.circleReturn.ACK,
  RPC_CHANNELS.circleReturn.CANCEL,
  RPC_CHANNELS.circleReturn.CANDIDATE,

  // preferences — device-local launcher and verified Admin organization state
  RPC_CHANNELS.preferences.GET_HOME_RECENT_APPS,
  RPC_CHANNELS.preferences.SET_HOME_RECENT_APPS,
  RPC_CHANNELS.preferences.GET_HOME_QUICK_ACCESS,
  RPC_CHANNELS.preferences.SET_HOME_QUICK_ACCESS,
  RPC_CHANNELS.preferences.GET_ORGANIZATION_CONTEXT_STORAGE,
  RPC_CHANNELS.preferences.UPDATE_ORGANIZATION_CONTEXT_STORAGE,
  RPC_CHANNELS.preferences.GET_PRODUCT_SPACE_CONTEXT_STORAGE,
  RPC_CHANNELS.preferences.UPDATE_PRODUCT_SPACE_CONTEXT_STORAGE,
  // POO-516 V2: first-run SETUP + 首次认识 state — every key lives in THIS
  // device's preferences.json keyed by the account × space context key, and
  // the insight engine runs in the local main process (V13), so the whole
  // family stays LOCAL_ONLY like the rest of the preferences block.
  RPC_CHANNELS.preferences.SHOULD_SHOW_SETUP,
  RPC_CHANNELS.preferences.DISMISS_SETUP,
  RPC_CHANNELS.preferences.DISMISS_INSIGHT,
  RPC_CHANNELS.preferences.GET_USER_NOTE_ENTRIES,
  RPC_CHANNELS.preferences.UPSERT_USER_NOTE_ENTRY,
  RPC_CHANNELS.preferences.DELETE_USER_NOTE_ENTRY,
  RPC_CHANNELS.preferences.GET_FIRST_RUN_SUGGESTIONS,
  RPC_CHANNELS.preferences.DISMISS_FIRST_RUN_SUGGESTION,
  RPC_CHANNELS.preferences.GET_FRONT_DESK_EXCLUDED_PROJECTS,
  RPC_CHANNELS.preferences.SET_FRONT_DESK_EXCLUDED_PROJECTS,
  // POO-516 V2: insight:start/cancel drive the LOCAL main-process engine and
  // insight:progress is its main → renderer push; neither is workspace-routable.
  RPC_CHANNELS.insight.START,
  RPC_CHANNELS.insight.CANCEL,
  RPC_CHANNELS.insight.PROGRESS,
  // POO-260 U-C11: the personal-memory manage page family — the trusted Admin
  // session is derived Main-side on every call (never from renderer args) and
  // the visibility gate reads Main-owned storage, so the whole family is
  // LOCAL_ONLY like the insight block above it.
  RPC_CHANNELS.memory.VISIBILITY,
  RPC_CHANNELS.memory.CAPABILITIES,
  RPC_CHANNELS.memory.GET_SETTINGS,
  RPC_CHANNELS.memory.UPDATE_SETTINGS,
  RPC_CHANNELS.memory.LIST_ENTRIES,
  RPC_CHANNELS.memory.ENTRY_DETAIL,
  RPC_CHANNELS.memory.UPDATE_ENTRY,
  RPC_CHANNELS.memory.TRASH_ENTRY,
  RPC_CHANNELS.memory.RESTORE_ENTRY,
  RPC_CHANNELS.memory.RESTORE_ENTRY_VERSION,
  RPC_CHANNELS.memory.LIST_HISTORY,
  RPC_CHANNELS.memory.TRASH_HISTORY,
  RPC_CHANNELS.memory.RESTORE_HISTORY,
  RPC_CHANNELS.memory.LIST_SUPPRESSIONS,
  RPC_CHANNELS.memory.RELEASE_SUPPRESSION,
  RPC_CHANNELS.memory.LIST_ORGANIZE_RUNS,

  // productSpace — device-local space selection state and the local runtime
  // execution gate (active executions live on the local session runtime)
  RPC_CHANNELS.productSpace.LIST,
  RPC_CHANNELS.productSpace.CATALOG,
  RPC_CHANNELS.productSpace.RESOLVE_LAUNCH,
  RPC_CHANNELS.productSpace.SET_SKILL_ENABLEMENT,
  RPC_CHANNELS.productSpace.INSTALL_SKILL,
  RPC_CHANNELS.productSpace.UNINSTALL_SKILL,
  RPC_CHANNELS.productSpace.LIST_ACTIVE_EXECUTIONS,
  RPC_CHANNELS.productSpace.STOP_ALL_EXECUTIONS,
  RPC_CHANNELS.productSpace.STOP_EXECUTION,
  RPC_CHANNELS.productSpace.PREPARE_SWITCH,
  RPC_CHANNELS.productSpace.STOP_SWITCH_EXECUTIONS,
  RPC_CHANNELS.productSpace.COMMIT_SWITCH,
  RPC_CHANNELS.productSpace.CANCEL_SWITCH,
  RPC_CHANNELS.productSpace.REVOKE_ACTIVE_CONTEXT,
  RPC_CHANNELS.productSpace.RESTORE_OFFLINE_VIEW,
  RPC_CHANNELS.productSpace.RESTRICT_ACTIVE_SPACE,
  RPC_CHANNELS.productSpace.GET_RESTRICTION_STATE,
  RPC_CHANNELS.productSpace.CLEANUP_LEGACY_STATE,
  // Space skill catalog reads run on the local trusted Admin session fence,
  // same boundary as the rest of productSpace.*.
  RPC_CHANNELS.productSpace.LIST_SKILLS,

  // 能力直通 (POO-667 C0): the extAccess family — CLI pairing, capability
  // catalog, the ONE audited invoke entry, the renderer management channels
  // and the pushes. Pairing secrets, the pair store and the audit log live
  // in THIS device's ~/.polo-ai/external-access/ (C1) and the caller-class
  // policy (renderer / paired / legacy-cli / remote) is enforced Electron
  // main-side; a remote workspace server has no pair store, so the whole
  // family must never proxy (plan 调用方策略表, patch 19 — 配对方调 pm:* 、
  // pc:* 原始通道一律被拒，外部写操作必须走 cap).
  RPC_CHANNELS.extAccess.PAIR_REQUEST,
  RPC_CHANNELS.extAccess.PAIR_STATUS,
  RPC_CHANNELS.extAccess.CAPABILITIES,
  RPC_CHANNELS.extAccess.INVOKE,
  RPC_CHANNELS.extAccess.PAIR_RESPOND,
  RPC_CHANNELS.extAccess.LIST_PAIRS,
  RPC_CHANNELS.extAccess.REVOKE_PAIR,
  RPC_CHANNELS.extAccess.SET_ENABLED,
  RPC_CHANNELS.extAccess.CONFIRM_RESPOND,
  RPC_CHANNELS.extAccess.AUDIT_TAIL,
  // Pushes (Main → renderer): same boundary as the channels they mirror.
  RPC_CHANNELS.extAccess.PAIR_REQUESTED,
  RPC_CHANNELS.extAccess.PAIR_RESOLVED,
  RPC_CHANNELS.extAccess.CONFIRM_REQUESTED,
  RPC_CHANNELS.extAccess.CONFIRM_RESOLVED,
  RPC_CHANNELS.extAccess.CHANGED,

  // 能力直通 (POO-667 C0): the project-directory refresh push. Fired by C4's
  // change executors on the LOCAL server that owns the trusted space scope;
  // like the rest of the pm namespace it re-proves the committed fence
  // server-side and has no remote consumer.
  RPC_CHANNELS.projectMembers.CHANGED,
])

// ---------------------------------------------------------------------------
// REMOTE_ELIGIBLE — runs on whichever server owns the workspace
// ---------------------------------------------------------------------------

export const REMOTE_ELIGIBLE_CHANNELS = new Set<string>([
  // POO-415: the compute-selection warm-up runs the SAME scoped resolver the
  // first sessions.CREATE runs — on the server that owns the workspace — so
  // the pre-warmed cache is the one that session creation actually reads.
  // Same routing class as sessions.CREATE below.
  RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION,

  // server — server-level operations (no workspace context needed)
  RPC_CHANNELS.server.GET_WORKSPACES,
  RPC_CHANNELS.server.CREATE_WORKSPACE,
  RPC_CHANNELS.server.GET_STATUS,
  RPC_CHANNELS.server.GET_HEALTH,
  RPC_CHANNELS.server.GET_ACTIVE_SESSIONS,
  RPC_CHANNELS.server.SHUTTING_DOWN,
  RPC_CHANNELS.server.STATUS_CHANGED,
  RPC_CHANNELS.server.HOME_DIR,

  // sessions — core session runtime
  RPC_CHANNELS.sessions.GET,
  RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY,
  RPC_CHANNELS.sessions.MARK_ALL_READ,
  // POO-467: the bell panel — same routing family as the unread summary it
  // extends (account+space aggregate, its push, and the seen-ledger write).
  RPC_CHANNELS.sessions.GET_NOTIFICATION_CENTER,
  RPC_CHANNELS.sessions.NOTIFICATION_CENTER_CHANGED,
  RPC_CHANNELS.sessions.MARK_NOTIFICATIONS_SEEN,
  RPC_CHANNELS.sessions.UNREAD_SUMMARY_CHANGED,
  RPC_CHANNELS.sessions.CREATE,
  // POO-438: the warm assistant subprocess must be pre-spawned on the SAME
  // server the first sessions.CREATE and the agent spawn will run on — same
  // routing class as CREATE (and admin.PREFETCH_COMPUTE_SELECTION): each
  // server warms its own machine's single slot for its own sessions.
  RPC_CHANNELS.sessions.PREWARM_AGENT,
  RPC_CHANNELS.sessions.CREATE_EDIT_POPOVER_SESSION,
  RPC_CHANNELS.sessions.DELETE,
  RPC_CHANNELS.sessions.GET_MESSAGES,
  RPC_CHANNELS.sessions.SEND_MESSAGE,
  RPC_CHANNELS.sessions.CANCEL,
  // POO-265 U3a: take-over / stop / hand-back runs on the server that owns
  // the session — same routing class as CANCEL.
  RPC_CHANNELS.sessions.BROWSER_CONTROL,
  // POO-265 U3a r1 (review M4): the control-mode mirror is PUSHED by the
  // SessionManager on the server that OWNS the session (unlike the
  // browserArea.* state broadcasts, which the desktop main process emits
  // locally). RoutedClient only subscribes REMOTE_ELIGIBLE channels on the
  // remote workspace client — LOCAL_ONLY here would make remote-workspace
  // renderers never see the takeover / stop at all.
  RPC_CHANNELS.browserArea.CONTROL_CHANGED,
  RPC_CHANNELS.sessions.KILL_SHELL,
  RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION,
  RPC_CHANNELS.sessions.RESPOND_TO_CREDENTIAL,
  RPC_CHANNELS.sessions.RESPOND_TO_QUESTION,
  RPC_CHANNELS.sessions.GET_EDIT_POPOVER_PENDING_QUESTION,
  RPC_CHANNELS.sessions.COMMAND,
  RPC_CHANNELS.sessions.GET_PENDING_PLAN_EXECUTION,
  RPC_CHANNELS.sessions.GET_PERMISSION_MODE_STATE,
  RPC_CHANNELS.sessions.GET_GOAL_PROJECTION,
  // POO-481 U4: the plan projection pull rides the same sessions:* class as
  // the goal pull (the runtime that owns the session answers it).
  RPC_CHANNELS.sessions.GET_PLAN_PROJECTION,
  RPC_CHANNELS.sessions.EVENT,
  RPC_CHANNELS.sessions.GET_MODEL,
  RPC_CHANNELS.sessions.SET_MODEL,
  RPC_CHANNELS.sessions.GET_FILES,
  RPC_CHANNELS.sessions.GET_NOTES,
  RPC_CHANNELS.sessions.SET_NOTES,
  RPC_CHANNELS.sessions.WATCH_FILES,
  RPC_CHANNELS.sessions.UNWATCH_FILES,
  RPC_CHANNELS.sessions.FILES_CHANGED,
  RPC_CHANNELS.sessions.SEARCH_CONTENT,
  RPC_CHANNELS.sessions.EXPORT,
  RPC_CHANNELS.sessions.IMPORT,
  RPC_CHANNELS.sessions.EXPORT_REMOTE_TRANSFER,
  RPC_CHANNELS.sessions.IMPORT_REMOTE_TRANSFER,
  // POO-240 P9: personal-history migration must run in the runtime that owns
  // the session store (local app OR remote workspace server), so it is
  // remote-eligible like the rest of sessions:*.
  // KNOWN LIMITATION (U4a): the fence (setRuntimeActiveProductSpace) is only
  // written by LOCAL_ONLY channels (COMMIT_SWITCH, RESTORE_OFFLINE_VIEW), so a
  // remote workspace server's fence is never set — every migration round there
  // fails closed with `ok: false, reason: 'fence-not-personal-space'` (and the
  // fence-less project-context resolver answers `unavailable`). No data risk:
  // personal sessions in a remote workspace's old root simply do not migrate
  // until fence + verified context are synced to remote (follow-up card).
  RPC_CHANNELS.sessions.MIGRATE_PERSONAL_HISTORY,

  // transfer — chunked large-payload import (sessions, resources)
  RPC_CHANNELS.transfer.START,
  RPC_CHANNELS.transfer.CHUNK,
  RPC_CHANNELS.transfer.COMMIT,
  RPC_CHANNELS.transfer.ABORT,

  // tasks — workspace content
  RPC_CHANNELS.tasks.GET_OUTPUT,

  // file — workspace files (not openDialog which is native)
  RPC_CHANNELS.file.READ,
  RPC_CHANNELS.file.READ_DATA_URL,
  RPC_CHANNELS.file.READ_PREVIEW_DATA_URL,
  RPC_CHANNELS.file.READ_BINARY,
  RPC_CHANNELS.file.READ_ATTACHMENT,
  RPC_CHANNELS.file.STORE_ATTACHMENT,
  RPC_CHANNELS.file.GENERATE_THUMBNAIL,

  // fs — workspace filesystem
  RPC_CHANNELS.fs.SEARCH,
  RPC_CHANNELS.fs.LIST_DIRECTORY,

  // credentials — remote server's credential state
  RPC_CHANNELS.credentials.HEALTH_CHECK,

  // llmConnections — LLM config lives on server running workspace
  RPC_CHANNELS.llmConnections.LIST,
  RPC_CHANNELS.llmConnections.LIST_WITH_STATUS,
  RPC_CHANNELS.llmConnections.GET,
  RPC_CHANNELS.llmConnections.GET_API_KEY,
  RPC_CHANNELS.llmConnections.SAVE,
  RPC_CHANNELS.llmConnections.DELETE,
  RPC_CHANNELS.llmConnections.TEST,
  RPC_CHANNELS.llmConnections.SET_DEFAULT,
  RPC_CHANNELS.llmConnections.SET_WORKSPACE_DEFAULT,
  RPC_CHANNELS.llmConnections.REFRESH_MODELS,
  RPC_CHANNELS.llmConnections.CHANGED,

  // chatgpt — OAuth via capability passthrough
  RPC_CHANNELS.chatgpt.START_OAUTH,
  RPC_CHANNELS.chatgpt.COMPLETE_OAUTH,
  RPC_CHANNELS.chatgpt.CANCEL_OAUTH,
  RPC_CHANNELS.chatgpt.GET_AUTH_STATUS,
  RPC_CHANNELS.chatgpt.LOGOUT,

  // copilot — OAuth via capability passthrough
  RPC_CHANNELS.copilot.START_OAUTH,
  RPC_CHANNELS.copilot.CANCEL_OAUTH,
  RPC_CHANNELS.copilot.GET_AUTH_STATUS,
  RPC_CHANNELS.copilot.LOGOUT,
  RPC_CHANNELS.copilot.DEVICE_CODE,

  // Claude OAuth — runs on workspace server so credentials and connection config
  // end up on the same server that will use them. Browser opening is client-side.
  // (ChatGPT OAuth stays LOCAL_ONLY — requires localhost callback server.)
  RPC_CHANNELS.onboarding.START_CLAUDE_OAUTH,
  RPC_CHANNELS.onboarding.EXCHANGE_CLAUDE_CODE,
  RPC_CHANNELS.onboarding.HAS_CLAUDE_OAUTH_STATE,
  RPC_CHANNELS.onboarding.CLEAR_CLAUDE_OAUTH_STATE,

  // settings — workspace-level settings
  RPC_CHANNELS.settings.SETUP_LLM_CONNECTION,
  RPC_CHANNELS.settings.TEST_LLM_CONNECTION_SETUP,
  RPC_CHANNELS.settings.GET_DEFAULT_THINKING_LEVEL,
  RPC_CHANNELS.settings.SET_DEFAULT_THINKING_LEVEL,

  // pi — provider config on workspace server
  RPC_CHANNELS.pi.GET_API_KEY_PROVIDERS,
  RPC_CHANNELS.pi.GET_PROVIDER_BASE_URL,
  RPC_CHANNELS.pi.GET_PROVIDER_MODELS,

  // preferences — workspace-level preferences
  RPC_CHANNELS.preferences.READ,
  RPC_CHANNELS.preferences.WRITE,

  // drafts — workspace content
  RPC_CHANNELS.drafts.GET,
  RPC_CHANNELS.drafts.SET,
  RPC_CHANNELS.drafts.DELETE,
  RPC_CHANNELS.drafts.GET_ALL,

  // sources — source config per-workspace
  RPC_CHANNELS.sources.GET,
  RPC_CHANNELS.sources.CREATE,
  RPC_CHANNELS.sources.DELETE,
  RPC_CHANNELS.sources.START_OAUTH,
  RPC_CHANNELS.sources.SAVE_CREDENTIALS,
  RPC_CHANNELS.sources.CHANGED,
  RPC_CHANNELS.sources.GET_PERMISSIONS,
  RPC_CHANNELS.sources.GET_MCP_TOOLS,

  // oauth — OAuth state management
  RPC_CHANNELS.oauth.START,
  RPC_CHANNELS.oauth.COMPLETE,
  RPC_CHANNELS.oauth.CANCEL,
  RPC_CHANNELS.oauth.REVOKE,

  // workspace — workspace config + images (sharp on headless)
  RPC_CHANNELS.workspace.GET_PERMISSIONS,
  RPC_CHANNELS.workspace.READ_IMAGE,
  RPC_CHANNELS.workspace.WRITE_IMAGE,
  RPC_CHANNELS.workspace.SETTINGS_GET,
  RPC_CHANNELS.workspace.SETTINGS_UPDATE,

  // permissions — workspace permissions. POO-425 U9: remembered grants are
  // persisted on the server that owns the session (a remote workspace keeps
  // its own remembered-grants.json), so list/delete must run there — same
  // routing class as sessions.RESPOND_TO_PERMISSION. POO-474: the website/
  // localSite rows of the same store (settings「网站」group) follow.
  RPC_CHANNELS.permissions.GET_DEFAULTS,
  RPC_CHANNELS.permissions.DEFAULTS_CHANGED,
  RPC_CHANNELS.permissions.LIST_REMEMBERED_GRANTS,
  RPC_CHANNELS.permissions.DELETE_REMEMBERED_GRANT,
  RPC_CHANNELS.permissions.LIST_WEBSITE_GRANTS,
  RPC_CHANNELS.permissions.DELETE_WEBSITE_GRANT,

  // skills — skill content per-workspace (not openEditor/openFinder which are local OS)
  RPC_CHANNELS.skills.GET,
  RPC_CHANNELS.skills.GET_FILES,
  RPC_CHANNELS.skills.DELETE,
  RPC_CHANNELS.skills.CHANGED,

  // Creator Skills — installation is owned by the active workspace server.
  RPC_CHANNELS.creatorSkills.GET_TARGET,
  RPC_CHANNELS.creatorSkills.INSTALL,
  RPC_CHANNELS.creatorSkills.CANCEL,
  RPC_CHANNELS.creatorSkills.UNINSTALL,
  RPC_CHANNELS.creatorSkills.LIST_BACKUPS,
  RPC_CHANNELS.creatorSkills.DELETE_BACKUPS,
  RPC_CHANNELS.creatorSkills.UPDATE_SAFETY_STATUS,
  RPC_CHANNELS.creatorSkills.IGNORE_VERSION,
  RPC_CHANNELS.creatorSkills.PROGRESS,

  // statuses — workspace metadata
  RPC_CHANNELS.statuses.LIST,
  RPC_CHANNELS.statuses.REORDER,
  RPC_CHANNELS.statuses.CHANGED,

  // labels — workspace metadata
  RPC_CHANNELS.labels.LIST,
  RPC_CHANNELS.labels.CREATE,
  RPC_CHANNELS.labels.DELETE,
  RPC_CHANNELS.labels.CHANGED,

  // views — workspace UI views
  RPC_CHANNELS.views.LIST,
  RPC_CHANNELS.views.SAVE,

  // toolIcons — workspace config
  RPC_CHANNELS.toolIcons.GET_MAPPINGS,
  RPC_CHANNELS.toolIcons.GET_CONFIG_PATH,

  // logo — workspace config
  RPC_CHANNELS.logo.GET_URL,

  // automations — workspace automations
  RPC_CHANNELS.automations.GET,
  RPC_CHANNELS.automations.TEST,
  RPC_CHANNELS.automations.SET_ENABLED,
  RPC_CHANNELS.automations.DUPLICATE,
  RPC_CHANNELS.automations.DELETE,
  RPC_CHANNELS.automations.GET_HISTORY,
  RPC_CHANNELS.automations.GET_LAST_EXECUTED,
  RPC_CHANNELS.automations.REPLAY,
  RPC_CHANNELS.automations.CHANGED,
  // 项目里的自动任务（POO-496）：本地执行、服务端存储——通道仍 LOCAL_ONLY，
  // 服务端访问走 server-core 的 admin-client（plan.md D7）。
  RPC_CHANNELS.automations.CREATE,
  RPC_CHANNELS.automations.UPDATE,
  RPC_CHANNELS.automations.RUN_NOW,
  RPC_CHANNELS.automations.LIST_PROJECT,
  RPC_CHANNELS.automations.CLAIM_RUN,
  // POO-497 PA-UI（W5-a）：运行记录分页读取——同一 LOCAL_ONLY 形状。
  RPC_CHANNELS.automations.LIST_RECORDS,

  // git — workspace filesystem
  RPC_CHANNELS.git.GET_BRANCH,

  // resources — workspace resource export/import
  RPC_CHANNELS.resources.EXPORT,
  RPC_CHANNELS.resources.IMPORT,

  // messaging — gateway channels run on workspace server
  RPC_CHANNELS.messaging.WA_REGISTER,
  RPC_CHANNELS.messaging.WA_INCOMING,
  RPC_CHANNELS.messaging.WA_BUTTON_PRESS,
  RPC_CHANNELS.messaging.WA_STATUS,
  RPC_CHANNELS.messaging.WA_QR,
  RPC_CHANNELS.messaging.WA_SEND,
  RPC_CHANNELS.messaging.WA_SEND_BUTTONS,
  RPC_CHANNELS.messaging.WA_SEND_TYPING,
  RPC_CHANNELS.messaging.WA_SEND_FILE,
  RPC_CHANNELS.messaging.WA_CONNECT,
  RPC_CHANNELS.messaging.WA_DISCONNECT,
  RPC_CHANNELS.messaging.BINDING_CHANGED,
  RPC_CHANNELS.messaging.PLATFORM_STATUS,
  RPC_CHANNELS.messaging.PENDING_CHANGED,
  RPC_CHANNELS.messaging.GET_CONFIG,
  RPC_CHANNELS.messaging.UPDATE_CONFIG,
  RPC_CHANNELS.messaging.TEST_TELEGRAM,
  RPC_CHANNELS.messaging.SAVE_TELEGRAM,
  RPC_CHANNELS.messaging.TEST_LARK,
  RPC_CHANNELS.messaging.SAVE_LARK,
  RPC_CHANNELS.messaging.DISCONNECT,
  RPC_CHANNELS.messaging.FORGET,
  RPC_CHANNELS.messaging.GET_BINDINGS,
  RPC_CHANNELS.messaging.GENERATE_CODE,
  RPC_CHANNELS.messaging.GENERATE_SUPERGROUP_CODE,
  RPC_CHANNELS.messaging.GET_SUPERGROUP,
  RPC_CHANNELS.messaging.UNBIND_SUPERGROUP,
  RPC_CHANNELS.messaging.UNBIND,
  RPC_CHANNELS.messaging.UNBIND_BINDING,
  RPC_CHANNELS.messaging.WA_START_CONNECT,
  RPC_CHANNELS.messaging.WA_SUBMIT_PHONE,
  RPC_CHANNELS.messaging.WA_UI_EVENT,
  // WeChat (ClawBot/iLink) pairing/connection flow — POO-486 U4
  RPC_CHANNELS.messaging.WECHAT_START_CONNECT,
  RPC_CHANNELS.messaging.WECHAT_UI_EVENT,
  // messaging access control — UI ↔ Server, per-platform owners + per-binding allow-list
  RPC_CHANNELS.messaging.GET_PLATFORM_OWNERS,
  RPC_CHANNELS.messaging.SET_PLATFORM_OWNERS,
  RPC_CHANNELS.messaging.GET_PLATFORM_ACCESS_MODE,
  RPC_CHANNELS.messaging.SET_PLATFORM_ACCESS_MODE,
  RPC_CHANNELS.messaging.GET_PENDING_SENDERS,
  RPC_CHANNELS.messaging.DISMISS_PENDING_SENDER,
  RPC_CHANNELS.messaging.ALLOW_PENDING_SENDER,
  RPC_CHANNELS.messaging.SET_BINDING_ACCESS,
  // POO-514 V2: the session-menu pin trio — bindings live in the workspace's
  // messaging dir on the server that owns it, same routing family as UNBIND.
  RPC_CHANNELS.messaging.PIN_CONNECTOR_CHANNEL,
  RPC_CHANNELS.messaging.UNPIN_CONNECTOR_CHANNEL,
  RPC_CHANNELS.messaging.LIST_CONNECTOR_PINS,
])

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

export function isLocalOnly(channel: string): boolean {
  return LOCAL_ONLY_CHANNELS.has(channel)
}

export function isRemoteEligible(channel: string): boolean {
  return REMOTE_ELIGIBLE_CHANNELS.has(channel)
}
