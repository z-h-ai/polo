/**
 * Always-on diagnostic event log (POO-222 K1 · OBS-LOG-01/02/03).
 *
 * A JSONL writer for the desktop main process, deliberately separate from the
 * debug logger: production builds write it too, it records structured events
 * only (never request/response bodies, prompts, passwords, codes or tokens),
 * rotates by size and keeps a fixed total cap.
 *
 * Safety model:
 * - Inert until `enableDiagLog()` runs (Electron main does this at startup, via
 *   `startDiagRun`). Tests, the WebUI server and the CLI never touch the
 *   user's `~/.polo-ai`.
 * - Never throws. A failed write is counted and dropped; it cannot affect any
 *   feature.
 * - Field whitelist per event name plus value scrubbing (`sanitize.ts`): a
 *   field the event does not declare is dropped even if a caller passes it.
 *
 * Main-process only (node:fs). The renderer reaches the tail through IPC.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG_DIR } from '../config/paths.ts';
import { setAdminRequestObserver, type AdminRequestFailureObservation } from '../admin/client.ts';
import { CLIENT_ERRORS_PATH, CLIENT_TIMINGS_PATH } from '../admin/types.ts';
import { coerceDiagField, type DiagFieldValue } from './sanitize.ts';
import { recordRecentAdminFailure } from './recent-failures.ts';
import { setTurnRuntimeDiagWriter } from './turn-runtime-diag.ts';

export const DIAG_LOG_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Rotated files kept besides the live one: diag.log.1, diag.log.2 → ≤ 6 MB total. */
export const DIAG_LOG_MAX_ROTATED_FILES = 2;
export const DIAG_LOG_DEFAULT_PATH = join(CONFIG_DIR, 'logs', 'diag.log');
const RUN_MARKER_FILE_NAME = '.diag-running';

/**
 * Field whitelist. Every event may only carry the fields listed here; the
 * writer drops anything else at runtime (the TypeScript input type is derived
 * from this table but callers can still cast around it).
 */
const EVENT_FIELDS = {
  app_start: ['version', 'build', 'os', 'osRelease', 'arch', 'packaged', 'prevRunExit'],
  app_prev_run_abnormal_exit: ['lastStartAt'],
  app_clean_shutdown: ['reason'],
  admin_login_started: ['method'],
  admin_login_server_result: ['method', 'ok', 'errorCode', 'status', 'requestId', 'durationMs'],
  admin_login_local_save: ['ok', 'errorCode'],
  admin_login_finished: ['method', 'ok', 'errorCode', 'status', 'requestId'],
  admin_post_login_sync_failed: ['errorCode', 'status', 'requestId'],
  admin_logout: ['ok', 'errorCode'],
  // POO-227: the signed-in session ended and the tokens are gone — on any
  // path, not only LOGOUT. `reason` is the call site's fixed code only.
  admin_session_ended: ['reason'],
  // POO-314 review F9: a token refresh that KEPT the stored credentials and
  // answered offline (rate limit, outage, undiagnosed answer). Machine codes
  // only — never token or payload content — so field logs can explain a
  // persistent offline state.
  admin_refresh_kept_offline: ['errorCode', 'status', 'requestId'],
  // POO-314 review F9: a validate failure or undiagnosed `{valid:false}`
  // verdict that KEPT the stored credentials. `code` is the verdict's wire
  // machine code when one arrived.
  admin_validate_kept_offline: ['code', 'errorCode', 'status', 'requestId'],
  // POO-224 K5: the injected desktop identity was refused, so no request of
  // this run carries `x-polo-client`. `reason` is a segment category only.
  admin_client_identity_rejected: ['reason'],
  admin_request_failed: ['method', 'pathTemplate', 'status', 'errorCode', 'requestId', 'traceId', 'durationMs', 'suppressedCount'],
  // POO-226 K3: one-click feedback. Counts and codes only — never the
  // description, never attachment content. `anonymous` records whether the
  // stored token was refused and the package went without it.
  support_report_submitted: ['anonymous', 'category', 'attachmentCount', 'attachmentBytes', 'ok', 'errorCode', 'status', 'requestId', 'reportNumber', 'durationMs'],
  // POO-226 OBS-FB-05: the diagnostics page probes the public auth config.
  support_connectivity_check: ['ok', 'status', 'errorCode', 'requestId', 'durationMs'],
  credential_check: ['healthy', 'issueTypes'],
  // POO-573 (BOOT-04): the boot watchdog. `boot_completed` records that the
  // whenReady chain walked to its end; `late` says the watchdog had already
  // fired (slow but eventually-completing boot). `boot_watchdog_fired` is the
  // "this run never finished starting" marker; `stage` is the fixed milestone
  // code that never completed.
  boot_completed: ['late'],
  boot_watchdog_fired: ['stage'],
  // POO-222 K4 (OBS-RPT-05): one line at startup recording whether the
  // reporting endpoint is configured and whether the user's toggle is on —
  // answers "why is nothing being reported" without opening a debugger.
  // POO-343: `sink` says whether the polo-admin client-error mirror has
  // somewhere to send to — `configured` (a resolvable admin URL),
  // `unconfigured` (readable config without a URL: the mirror stays inert)
  // or `pending` (POO-343 review P3: the config could not be read yet at
  // startup, the mirror queues for a lazy re-resolution) — so the
  // diagnostics page can answer "why does the server see no client errors".
  error_reporting_status: ['configured', 'enabled', 'sink'],
  // POO-222 K4: "back up and reset" outcome. Counts and codes only — never
  // the backup paths or any store content.
  credential_store_reset: ['ok', 'errorCode', 'backupCount'],
  app_update: ['stage', 'currentVersion', 'latestVersion'],
  // POO-486 U2: connector connect lifecycle (spec §5.1 开始/完成/时长埋点).
  // Counts and codes only — never the account, space or verification URL.
  // `reason` distinguishes user_cancelled (用户取消) from the failure family.
  // POO-576/579: `detail` is the coarse failure bucket (ConnectorFailureDetail)
  // behind the raw `reason` — a fixed machine token, never free text.
  connector_connect_started: ['connector'],
  connector_connect_finished: ['connector', 'ok', 'reason', 'durationMs', 'detail'],
  // POO-486 P1-5: the boot sweep zeroed a stale 'connecting' row (a process
  // died mid-flow; no session could ever have settled it). Counts only.
  connector_connecting_sweep: ['connector'],
  // POO-513 U6: the boot backfill seeded a connected row's owner from the
  // platform identity. Counts only.
  connector_owner_backfilled: ['connector'],
  // POO-576/579：只记计数与代码，不记账号/空间。`connector_boot_reset` = 启动
  // 清扫把残留的 connecting 行复位（`reason` 为固定机器码）；
  // `config_recovered` = 工作区配置恢复的来源（`source` 为闭合词表：
  // recovered_backup | claimed_anchors | claimed_unique | created；review 8:
  // `reason` 为 recovery notes 的固定机器码 —— reset-marker |
  // lone-unanchored-data-dir | ambiguous-unanchored-dirs）。
  connector_boot_reset: ['connector', 'reason'],
  // POO-578 真机缺口①: the bus websocket reconnect bounce — the channel
  // chain (consumer + daemon) was respawned after a silent post-reconnect
  // delivery death. Counts only (`reason` is a fixed machine code).
  connector_channel_bounce: ['connector', 'ok', 'reason'],
  // POO-664: chat feedback + channel honesty. Counts, codes and durations
  // ONLY — never message text, never message/channel ids.
  // `chat_feedback_*` = the gateway processing-feedback coordinator's
  // lifecycle (`outcome` = succeeded|replied|cancelled|failed; `category`
  // = timeout|network|permission|quota|generic; `nudge` = the 1-based
  // 还在办 counter). `chat_reaction_failed` op = create|delete|list,
  // errorCode = spawn_error|nonzero_exit|timeout|parse.
  chat_feedback_started: ['platform', 'batchSize'],
  chat_feedback_settled: ['platform', 'outcome', 'category', 'batchSize', 'durationMs'],
  chat_feedback_nudge: ['platform', 'nudge', 'durationMs'],
  chat_feedback_retry_offered: ['platform', 'category'],
  chat_feedback_retry_accepted: ['platform', 'category'],
  chat_reaction_failed: ['platform', 'op', 'errorCode'],
  // `connector_channel_reconnecting`/`connector_channel_recovered` = the
  // feishu channel's honest transient-interruption row state (`reason` =
  // consumer_transient_exit|bus_bounce|worker_crash; `noticeSent` = whether
  // the one-shot recovery notice went out; cooldown dedupes, never spams).
  connector_channel_reconnecting: ['connector', 'reason'],
  connector_channel_recovered: ['connector', 'durationMs', 'noticeSent'],
  // `connector_worker_respawn` = the wechat worker auto-respawn ladder
  // (`attempt` = 1-based; ok:false + reason:'crash_loop' = ladder exhausted).
  connector_worker_respawn: ['connector', 'ok', 'attempt', 'reason'],
  // POO-665: the inbound merge layer + chat media + quote fetch + outbound
  // chat-file sends. Counts and machine codes ONLY — never message ids,
  // message text or file keys. `mode` ∈ silence|pair|limit|single;
  // media `reason` ∈ download_failed|too_large|timeout|unsupported;
  // quote `reason` ∈ not_found|error|timeout; chat-file `reason` ∈
  // sent|too_large|unsupported_type|platform_rejected|stage_failed.
  messaging_inbound_merged: ['platform', 'count', 'mode'],
  // POO-666 U8: cliDetail（CLI stderr/stdout 尾部＋完整参数）随失败事件留痕——
  // 两次真机 download_failed 无法归因时，判别信息只能靠失败路径自带。
  connector_inbound_media_failed: ['connector', 'ok', 'reason', 'cliDetail'],
  connector_quote_unavailable: ['connector', 'ok', 'reason', 'quotedMessageId', 'mgetExit'],
  connector_chat_file_send: ['connector', 'ok', 'reason'],
  config_recovered: ['source', 'reason'],
  // POO-255: high-frequency failure families. The closure record of a
  // coalescing window is the latest representative plus `suppressedCount`.
  attachment_store_failed: ['stage', 'errorCode', 'errorSummary', 'isProjectSession', 'attachmentType', 'suppressedCount'],
  project_file_upload_failed: ['stage', 'errorCode', 'errorSummary', 'suppressedCount'],
  // POO-256: a deterministically rejected/conflicting billing outbox entry was
  // quarantined (never replayed). Counts and codes only — never a runId.
  // POO-247 (BRC): the shared quarantine decision adds `source` (app |
  // assistant), `reason` (conflict | rejected | not_found |
  // not_found_exhausted), `attempts` (persisted 404 counter) and `entryRef`
  // (first 12 hex of the journal key). Still no runId / requestId / path /
  // receipt — the APP-BREC-11 privacy constraint holds.
  billing_entry_quarantined: ['kind', 'phase', 'source', 'reason', 'attempts', 'entryRef', 'errorCode', 'status'],
  // POO-424 (BILL-STOP-04): one bounded outcome line per startup-sweep attempt
  // of runs a previous process left behind. Counts only — never a runId,
  // requestId, receipt or journal key. `remaining` > 0 means the sweep stays
  // pending and the 30 s recover tick re-attempts it.
  billing_sweep_outcome: ['swept', 'failed', 'remaining'],
  // POO-424 (round-2 review M5): ONE line when a run's consecutive
  // unacknowledged finish attempts reach the retry cap and the session
  // registry stops retrying (the server's 12–24 h timeout settlement is the
  // backstop). Counts only — never a runId, requestId, receipt or journal key.
  billing_finish_retry_capped: ['attempts'],
  // POO-288: a locally rejected credential-proxy request (never a plain client
  // cancel — those stay silent). `reason` is the caller-side sanitised message
  // (fixed text or scrubbed/pathless summary), `status` the HTTP status the
  // child actually saw. A flood of identical rejections coalesces like the
  // other failure families below.
  credential_proxy_rejected: ['status', 'reason', 'suppressedCount'],
  // POO-409 W0: one managed model request's admission timing — the monotonic
  // beforeSend→send duration of the trusted billing chain (plus the machine
  // errorCode when the admission fails before send). Counts, durations and
  // codes only: never the request body, the model name or a credential.
  // POO-409 review M1: only billing callers and un-aborted requests write it,
  // and its `ok:true` records coalesce (see COALESCE_SUCCESS_ONLY_FAMILIES).
  // POO-409 review L1: the durable stage, the response end and the network
  // settle each stamp epoch ms (`stageAt`/`endedAt`/`settledAt`), so the
  // end→settle latency can be derived per recorded request.
  credential_proxy_admission: ['ok', 'durationMs', 'errorCode', 'stageAt', 'endedAt', 'settledAt'],
  // POO-240 P7: the first-entry default-project command's closure. Outcomes
  // and codes only — never the project name or the target project id.
  default_project_ensure: ['spaceKind', 'outcome', 'reason', 'errorCode', 'status', 'durationMs'],
  // POO-240: one record per personal-history migration round. Counts only —
  // never session ids, paths or header content. `reason` is a fixed failure
  // detail: a whole-call failure, a per-session skip reason
  // (corrupt-header / target-exists-no-journal / diverged-kept-for-human / …)
  // or `pending-agent-resume` (an armed answer→resume kept the session busy).
  personal_history_migration: ['migrated', 'skipped', 'busy', 'conflicts', 'durationMs', 'reason'],
  // POO-343: one batch of mirrored client-error events was dropped (refused
  // or unreachable polo-admin). Counts and codes only — never the events
  // themselves, which were already scrubbed but are not retried either.
  // POO-343 review (P3): the counts have the sink's own field names —
  // `droppedEvents` is the batch lost with a failed flush, `rejected` the
  // events the server refused per its 202 receipt. `suppressedCount` stays
  // reserved for the coalescer's own closure records (the count of folded
  // identical records below), so the two meanings never collide in one
  // family.
  error_event_sink_failed: ['errorCode', 'status', 'rejected', 'droppedEvents'],
  // POO-343: an error-level main-process log entry, mirrored into the
  // diagnostic log in production builds (the debug file log does not exist
  // there). `scope` is the electron-log scope, `errorSummary` a scrubbed,
  // truncated summary — counts and codes only, never a stack.
  logged_error: ['scope', 'errorCode', 'errorSummary', 'suppressedCount'],
  // POO-361 (rule 05): a session tool rejected its arguments (strict
  // validation after UI-metadata stripping). Names and categories only:
  // `toolName`/`kind`/`model` identify who failed and why, `unknownKeys` and
  // `issues` carry field NAMES and validation paths (never a parameter
  // value), so the feedback diag-tail can explain a rejected call without
  // recording what the model sent. `suppressedCount` is the coalescer's
  // closure counter (POO-255), below.
  session_tool_args_rejected: ['toolName', 'kind', 'unknownKeys', 'issues', 'model', 'suppressedCount'],
  // POO-413 (PERF-M1): the bootstrap entry (dist/entry.cjs) records the V8
  // compile-cache outcome BEFORE the main bundle loads — the API's status
  // code and the cache directory, nothing else (a fixed code when the data
  // directory itself is unavailable). `reason` is the failure's bare errno
  // code (ENOTDIR, EACCES, …) produced by the entry's pure extractor — the
  // raw message never crosses the handoff.
  compile_cache_status: ['status', 'dir', 'reason'],
  // POO-437: one timing record per conversation turn, written at the turn's
  // terminal exit (complete / aborted / error). Durations, counts and enum
  // values ONLY — never a prompt, a reply, a token, a file name or a path
  // (the whole record is discarded when any field fails
  // `normalizeTurnTimingRecord` below). One record per turn is the sample:
  // this family is deliberately NOT in COALESCE_KEY_FIELDS, so the
  // coalescing gate never folds, samples or budgets it away.
  // Timing baseline (contract note): the clock starts AFTER the turn is
  // committed (the message is persisted and flushed), not at the literal
  // "send" click — a cold session's lazy agent load is part of the measured
  // window. `retries` is currently always 0 (pi's automatic retries do not
  // cross the event adapter yet) and an app-SDK record's `httpErrors` is
  // currently always 0 (the sandboxed backend does not surface them).
  turn_timing: [
    'v', 'appVersion', 'platform', 'sessionKind', 'billing', 'newSession', 'modelFamily', 'stopReason',
    'sendToAgentReadyMs', 'agentReadyToChatStartingMs', 'chatStartingToFirstActivityMs', 'chatStartingToFirstTextMs',
    'totalMs', 'steps', 'retries', 'httpErrors',
  ],
  // POO-437 review: the server accepted the batch but refused some records —
  // counts ONLY (never the refused records themselves). Mergeable, never
  // retried: this is the client-side visibility of a client/admin contract
  // drift (the whole batch silently vanishing from the aggregates).
  timing_upload_rejected: ['accepted', 'rejected'],
  // POO-438: whether a managed-desktop send's agent started on the prewarmed
  // assistant subprocess (`adopted: true`) or fell back to a fresh spawn
  // (`adopted: false`). Boolean only — no paths, no fingerprints. Final
  // arbitration: `reason` is a FIXED machine token for a refusal or fallback,
  // declared by PiAgent's AgentWarmAdoptedReason — unauthorized |
  // custom_endpoint | bedrock | no_warm_child | fingerprint_mismatch |
  // handshake_failed. A true adoption carries no `reason` field at all.
  agent_warm_adopted: ['adopted', 'reason'],
  // POO-479: a turn-runtime observer hook threw (the output-limit streamFn
  // wrapper's hooks). A bug in the OBSERVER, never the request path — the
  // hook name is a fixed machine token and `reason` the scrubbed error
  // summary. Coalesces like the failure families below so one poisoning hook
  // firing per stream delta cannot flood the diag tail.
  turn_runtime_hook_failed: ['hook', 'reason', 'suppressedCount'],
  // POO-568 review P2-1: the microcompact pressure reading's estimate
  // bookkeeping — the first fixed-overhead calibration (once per install)
  // and the no-evidence fallback — is INFORMATIONAL, never a failure:
  // routing it through `turn_runtime_hook_failed` wrote one fake failure
  // line per new session's first request while the log was enabled. `kind`
  // is the closed source token ('calibrated' | 'fallback'), `reason` the
  // bounded machine summary (token numbers and fixed words only).
  turn_runtime_estimate_note: ['kind', 'reason'],
  // POO-479 unit 4: the pi worker's ONE per-turn terminal (plan §3 worker→main).
  // `outcome` is the closed worker terminal token, `reasons` the machine
  // tokens from polo_turn_end.reasons, the auto-continuation tallies the
  // worker reports (0 until POO-480 wires the paths). Counts and
  // tokens only — never message content. POO-481: `planNudges` joins the
  // counters (the plan continuation loop's hidden keep-going reminders;
  // main-process turnTimingRetries sums it too).
  turn_outcome: [
    'outcome', 'reasons', 'continuations', 'thinkingRetries', 'emptyRetries',
    'toolBlocks', 'limitDowngrades', 'overflowResends', 'compactions', 'segments',
    'planNudges',
  ],
  // POO-479 unit 4: the no-motion watchdog fired (plan Q6). `attempt` 1 =
  // silent replay of the same user message (no UI trace), 2 = the second
  // silent round ends the turn no_response. `messageId` is the machine id of
  // the affected user message — never its content.
  turn_no_motion_resend: ['messageId', 'attempt'],
  // POO-481 U5 (plan §6 核验): one line per MAIN-process independent plan
  // verification attempt. `ok` mirrors the plan_verify_response bit,
  // `outcome` is the strict-parse resolution ('passed' | 'failed' | 'error')
  // or the failure category ('no_list' | 'no_agent' | 'cancelled' |
  // 'timeout' | 'query_failed' | 'abnormal_query' | 'unparseable'),
  // `failedCount` counts passed:false items. Counts, durations and machine
  // codes only — never the prompt material, the file excerpts or the model
  // name.
  plan_verify: ['ok', 'outcome', 'failedCount', 'durationMs', 'errorSummary'],
  // POO-533: one delegate_run lifecycle record per brain (started / settled /
  // rejected). Counts, tier names and machine codes only — NEVER the task
  // text, the model name or the cost (those live in delegate-log.jsonl).
  delegate_run: ['status', 'tier', 'code', 'durationMs'],
  // POO-534: one line per pre-delivery check request (出场② 的新停泊点).
  // `outcome` is the closed token: 'passed' | 'failed(round N)' |
  // 'skipped_budget' | 'skipped_no_time' | 'skipped_goal' | 'unavailable' |
  // 'unparseable' | 'timeout' | 'cancelled' | 'no_agent' | 'error' — counts
  // and machine codes only (details live in delegate-log.jsonl).
  pre_deliver_verify: ['ok', 'outcome', 'durationMs', 'errorSummary'],
  // POO-560 脑库卡 E：沉淀写失败与观察者自身异常（写入抛错或观察者
  // 意外各落一条；开关关/无可信 scope/离线只读三态静默不落）。`outcome`
  // 是闭合词表：
  // 'save_failed' | 'observe_failed'（E 审查收口 P3：
  // 观察者自身异常也留一条痕，先例 turn_runtime_hook_failed——被吞掉的异
  // 常不算写失败，词表单独成词）；count = 受影响条目数（当前恒 1——一次
  // 包装调用至多一条），errorSummary = 机器可读原因（pathless：含路径分
  // 隔符的 message 整体省略，只留 errno/syscall——E 审查收口 P2，用户自取
  // 的文件夹名不得随反馈包上传；F 审查收口 P3：save_failed 的 message 一
  // 概不透传——写侧校验消息内嵌条目名，改用固定机器词+errno/syscall）。
  // 任务文本与条目内容不落（细节在会话/工作区的库文件）。
  brain_library_write: ['outcome', 'count', 'errorSummary'],
  // POO-611: one line per admin sync's official sub-agents roster outcome.
  // `outcome` is the closed token: 'unsupported_version' (wrong-versioned
  // delivery) | 'fallback_all_invalid' (non-empty roster, zero valid entries —
  // built-in fallback applies) | 'dropped_invalid' (some entries dropped) |
  // 'write_failed' (cache persistence threw — the sync itself still succeeds).
  // `count` = received entries (fallback_all_invalid) / dropped entries
  // (dropped_invalid, including enabled:false and over-cap entries) / 0
  // otherwise. An ABSENT roster field counts as "not configured" and never
  // logs. Counts and machine codes only — never entry content.
  // POO-610 (C4 review hand-off ③): `errorSummary` on 'write_failed' only —
  // fixed machine word + errno/syscall via machineWordDiagSummary (brain_
  // library_write precedent: write-side error messages embed local paths, so
  // the message itself never travels).
  sub_agents_sync: ['outcome', 'count', 'errorSummary'],
} as const;

/**
 * POO-437 — the `turn_timing` record vocabulary and validator.
 *
 * The record answers "where did the time between send and the first
 * character go" per client version and billing protocol. Its privacy posture
 * is the whole design: every field is a number or one of the enums below —
 * there is no free-text field at all, and `normalizeTurnTimingRecord`
 * discards the WHOLE record when any field is missing, unknown, out of range
 * or off-vocabulary (fail closed, never partially send).
 */

/** Wire contract version; bumped only when the field set changes. */
export const TURN_TIMING_VERSION = 1 as const;

/** Where the turn ran. `desktop` = the SessionManager send path, `sdk` = an app-SDK session. */
export const TURN_TIMING_SESSION_KINDS = ['desktop', 'sdk'] as const;
/** The billing protocol this turn rode (`none` = no admission chain at all). */
export const TURN_TIMING_BILLING_PROTOCOLS = ['none', 'legacy', 'v2'] as const;
/** Coarse model family; the model id itself never leaves the machine. */
export const TURN_TIMING_MODEL_FAMILIES = ['deepseek', 'glm', 'unknown'] as const;
/**
 * Why the turn ended, in pi's stop-reason vocabulary at turn granularity.
 * The desktop send path derives end_turn / tool_use / aborted / error from
 * the event stream (a loop that ends right after a tool boundary is
 * `tool_use`; `SessionManager` maps the two-class stream to this set).
 * POO-479 unit 4: the worker's turn outcomes land here too (plan §3 终态表
 * 计时 stopReason column) — output_limit / thinking_only / empty_response
 * for turns that completed short, stalled / no_response / compaction_failed
 * for the error-path endings. `unknown` covers an exit that carries no stop
 * information; no current code path produces it.
 */
export const TURN_TIMING_STOP_REASONS = [
  'end_turn', 'tool_use', 'aborted', 'error', 'unknown',
  'output_limit', 'thinking_only', 'empty_response', 'stalled', 'no_response', 'compaction_failed',
] as const;

export type TurnTimingSessionKind = (typeof TURN_TIMING_SESSION_KINDS)[number];
export type TurnTimingBilling = (typeof TURN_TIMING_BILLING_PROTOCOLS)[number];
export type TurnTimingModelFamily = (typeof TURN_TIMING_MODEL_FAMILIES)[number];
export type TurnTimingStopReason = (typeof TURN_TIMING_STOP_REASONS)[number];

/** Same segment vocabulary the `x-polo-client` identity header validates. */
const TURN_TIMING_APP_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
/**
 * `<os>-<arch>` (e.g. `darwin-arm64`) — EXACTLY the contract's
 * `identifierPattern` (packages/shared/src/admin/__fixtures__/
 * client-timings-contract.v1.json): one pattern, one source of truth, so the
 * admin's SAFE_IDENTIFIER_PATTERN can never disagree with this validator.
 * The historical `darwin/arm64` shape is rejected — the backend's parser
 * never accepted it.
 */
const TURN_TIMING_PLATFORM_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
/**
 * Field bounds come from the contract file (see the contract-consistency
 * test): durations are bounded at one day, steps at 1000, the failure counts
 * at 50 — the backend refuses anything beyond these, and a record this
 * client accepts but the backend rejects would be silently lost anyway
 * (worse: it would burn the hourly budget). Anything off-bounds is dropped
 * HERE, before the record can consume quota.
 */
const TURN_TIMING_MAX_DURATION_MS = 86_400_000;
const TURN_TIMING_MAX_STEPS = 1_000;
const TURN_TIMING_MAX_FAILURES = 50;

export interface TurnTimingRecord {
  v: typeof TURN_TIMING_VERSION;
  appVersion: string;
  platform: string;
  sessionKind: TurnTimingSessionKind;
  billing: TurnTimingBilling;
  newSession: boolean;
  modelFamily: TurnTimingModelFamily;
  stopReason: TurnTimingStopReason;
  /**
   * Phase durations. `null` means the phase was NOT reached before the turn
   * ended (the backend aggregates only non-null values) — the exit moment is
   * never substituted for a phase the turn never got to. `totalMs` is always
   * a number.
   */
  sendToAgentReadyMs: number | null;
  agentReadyToChatStartingMs: number | null;
  chatStartingToFirstActivityMs: number | null;
  chatStartingToFirstTextMs: number | null;
  totalMs: number;
  steps: number;
  retries: number;
  httpErrors: number;
}

/** The exact key set of `TurnTimingRecord`, used for the fail-closed key check. */
const TURN_TIMING_KEYS: ReadonlySet<string> = new Set([
  'v', 'appVersion', 'platform', 'sessionKind', 'billing', 'newSession', 'modelFamily', 'stopReason',
  'sendToAgentReadyMs', 'agentReadyToChatStartingMs', 'chatStartingToFirstActivityMs', 'chatStartingToFirstTextMs',
  'totalMs', 'steps', 'retries', 'httpErrors',
]);

function isTurnTimingEnum<T extends string>(value: unknown, vocabulary: readonly T[]): value is T {
  return typeof value === 'string' && (vocabulary as readonly string[]).includes(value);
}

function isTurnTimingCount(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

function isTurnTimingDuration(value: unknown): value is number {
  return isTurnTimingCount(value, TURN_TIMING_MAX_DURATION_MS);
}

/**
 * Validate one turn-timing record against the contract. Returns the record
 * as-is when every field is legal, and `null` — never a partial record —
 * when anything is off: a missing field, an unknown field, a non-integer or
 * negative duration, an out-of-vocabulary enum, or a string field that is
 * not a bounded identifier/enum value. The four phase fields may also be
 * `null` (the phase was not reached); `totalMs` may not. This is the ONLY
 * shape that may be written to the diagnostic log or queued for upload.
 */
export function normalizeTurnTimingRecord(input: unknown): TurnTimingRecord | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!TURN_TIMING_KEYS.has(key)) return null;
  }
  if (record.v !== TURN_TIMING_VERSION) return null;
  if (typeof record.appVersion !== 'string' || !TURN_TIMING_APP_VERSION_PATTERN.test(record.appVersion)) return null;
  if (typeof record.platform !== 'string' || !TURN_TIMING_PLATFORM_PATTERN.test(record.platform)) return null;
  if (!isTurnTimingEnum(record.sessionKind, TURN_TIMING_SESSION_KINDS)) return null;
  if (!isTurnTimingEnum(record.billing, TURN_TIMING_BILLING_PROTOCOLS)) return null;
  if (typeof record.newSession !== 'boolean') return null;
  if (!isTurnTimingEnum(record.modelFamily, TURN_TIMING_MODEL_FAMILIES)) return null;
  if (!isTurnTimingEnum(record.stopReason, TURN_TIMING_STOP_REASONS)) return null;
  // The phase fields are nullable: `null` is "not reached", a number must be
  // a bounded duration. `totalMs` is never null.
  for (const field of ['sendToAgentReadyMs', 'agentReadyToChatStartingMs', 'chatStartingToFirstActivityMs', 'chatStartingToFirstTextMs'] as const) {
    const value = record[field];
    if (value !== null && !isTurnTimingDuration(value)) return null;
  }
  if (!isTurnTimingDuration(record.totalMs)) return null;
  if (!isTurnTimingCount(record.steps, TURN_TIMING_MAX_STEPS)) return null;
  for (const field of ['retries', 'httpErrors'] as const) {
    if (!isTurnTimingCount(record[field], TURN_TIMING_MAX_FAILURES)) return null;
  }
  return record as unknown as TurnTimingRecord;
}

/**
 * POO-255: which event families fold, and which fields decide "same failure
 * happening again". Two records of one family share a bucket only when these
 * whitelisted, ALREADY-SCRUBBED fields are equal; everything else about the
 * records may differ. Events not listed here (`app_start`,
 * `app_clean_shutdown`, `admin_login_*`, `app_update`, `credential_*`,
 * `support_*`, `error_reporting_status`, …) are NEVER coalesced.
 */
export const COALESCE_KEY_FIELDS = {
  admin_request_failed: ['method', 'pathTemplate', 'status', 'errorCode'],
  attachment_store_failed: ['stage', 'errorCode', 'isProjectSession'],
  project_file_upload_failed: ['stage', 'errorCode'],
  credential_proxy_rejected: ['status', 'reason'],
  // POO-343: one signature per (code, status) — the same refusal of the same
  // endpoint folds; a different answer does not.
  error_event_sink_failed: ['errorCode', 'status'],
  // POO-343: two `logged_error` records fold only when both the scope and the
  // scrubbed summary match — different errors stay apart, a flood of the same
  // error is bounded by the per-family budget.
  logged_error: ['scope', 'errorSummary'],
  // POO-361: one signature per (toolName, kind) — a model retrying the same
  // rejected call in a tight loop (FB-RQZB-Y2D7: 10 identical retries in
  // ~30s) folds into one bucket instead of flooding the diag tail; a
  // different tool, or a different failure category of the same tool, keeps
  // its own bucket. Window, pass-through and per-family budget are the
  // shared constants below.
  session_tool_args_rejected: ['toolName', 'kind'],
  // POO-409 review M1: every folded success shares one signature — a long
  // agent session's per-request admission lines sample down to the window's
  // pass-through plus one closure instead of pushing failure history out of
  // the support-report tail. Failure records of this family never enter the
  // gate at all (COALESCE_SUCCESS_ONLY_FAMILIES below), so `ok` is the only
  // key field and the failures keep their verbatim errorCode lines.
  credential_proxy_admission: ['ok'],
  // POO-437: one counts-only line per refused timings batch — consecutive
  // refusals of the same shape fold (the drift is visible without flooding
  // the tail). The counts are the signature: a different (accepted,
  // rejected) split keeps its own bucket.
  timing_upload_rejected: ['accepted', 'rejected'],
  // POO-479: one signature per (hook, reason) — a hook throwing on every
  // event of a long stream folds into one bucket instead of flooding the log;
  // a different hook, or a different failure of the same hook, keeps its own
  // bucket.
  turn_runtime_hook_failed: ['hook', 'reason'],
  // POO-560 脑库卡 E 审查收口（P3）: one signature per (outcome, summary) —
  // 同一写入目标的同一类失败（如持续不可用的库档让每个沉淀候选都
  // save_failed）折进一个桶，不再逐候选刷屏；词表不同的 outcome 或不同
  // 原因各留各的桶。
  brain_library_write: ['outcome', 'errorSummary'],
  // POO-611: one signature per outcome — the same broken roster re-delivered
  // by repeated syncs folds into one bucket; a different failure shape keeps
  // its own. POO-610 (hand-off ③): write_failed summaries join the signature
  // (brain_library_write precedent) so a persisting disk failure and a
  // transient one stay apart. Successes ('ok') never enter the log (no
  // record is written).
  sub_agents_sync: ['outcome', 'errorSummary'],
} as const;

/**
 * POO-409 review M1: families whose SUCCESS records fold while their FAILURE
 * records always land verbatim. A success is routine traffic whose volume
 * must not push the failure history out of the 400-line support-report tail;
 * a failure is the history that matters and is never sampled away.
 */
const COALESCE_SUCCESS_ONLY_FAMILIES: ReadonlySet<string> = new Set(['credential_proxy_admission']);

/** A coalescing window: 60 seconds per signature. */
export const COALESCE_WINDOW_MS = 60_000;
/** Records of one signature that land verbatim before folding starts. */
export const COALESCE_PASS_THROUGH = 3;
/** Each coalescable event family may land at most this many records per
 * 60-second window; further arrivals of THAT family are counted as budget
 * overflow, and one family's spike cannot starve another family's records. */
export const COALESCE_GLOBAL_BUDGET = 30;

/**
 * The virtual per-family buckets that collect records dropped by that
 * family's budget (their own signature may not even have used its
 * pass-through allowance yet), keyed `${COALESCE_BUDGET_OVERFLOW_KEY}:${event}`.
 * Each flushes as ONE closure record — the latest overflow representative
 * plus `suppressedCount` — so a budget spike cannot fan out into one closure
 * line per signature either, and the count stays attributed to its family.
 */
const COALESCE_BUDGET_OVERFLOW_KEY = '__budget_overflow__';

/** Above this many live buckets, `coalesceRecord` sweeps the expired ones
 * (closing out what they suppressed first) so distinct signatures cannot
 * accumulate forever. */
const COALESCE_BUCKET_SWEEP_THRESHOLD = 512;

interface DiagCoalesceBucket {
  /** Window start of THIS bucket's 60s cycle (ms epoch). */
  windowStart: number;
  passedThrough: number;
  suppressed: number;
  /** Latest record seen for this signature, pass-through or suppressed. */
  latest: DiagLogRecord;
}

interface DiagCoalesceState {
  buckets: Map<string, DiagCoalesceBucket>;
  /** Start of the current budget window (ms epoch); 0 = not opened. */
  budgetWindowStart: number;
  /** Per event family: records consumed from the current budget window. */
  budgetUsedByEvent: Map<string, number>;
}

const coalesceState: DiagCoalesceState = {
  buckets: new Map(),
  budgetWindowStart: 0,
  budgetUsedByEvent: new Map(),
};

function resetDiagCoalesceState(): void {
  coalesceState.buckets.clear();
  coalesceState.budgetWindowStart = 0;
  coalesceState.budgetUsedByEvent.clear();
}

export type DiagEventName = keyof typeof EVENT_FIELDS;

export type DiagEventInput = {
  [K in DiagEventName]: { event: K } & Partial<Record<(typeof EVENT_FIELDS)[K][number], DiagFieldValue>>;
}[DiagEventName];

export interface DiagLogRecord {
  ts: string;
  event: DiagEventName;
  // `null` is a value here (POO-437: the timing record's four nullable phase
  // keys land verbatim — "not reached" must stay distinguishable from absent).
  [field: string]: string | number | boolean | readonly string[] | null | undefined;
}

export type DiagPrevRunExit = 'first_run' | 'clean' | 'abnormal';

export interface DiagAppInfo {
  version: string;
  build: string;
  os: string;
  osRelease: string;
  arch: string;
  packaged: boolean;
}

export interface DiagLogOptions {
  /** Defaults to `<CONFIG_DIR>/logs/diag.log`. */
  filePath?: string;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
}

interface DiagLogState {
  enabled: boolean;
  filePath: string;
  markerPath: string;
  maxFileBytes: number;
  maxRotatedFiles: number;
  /** Bytes in the live file; `-1` until the first write stats it. */
  currentBytes: number;
  /** Writes dropped because of an I/O or serialization failure. In-memory only. */
  dropped: number;
  listeners: Set<(record: DiagLogRecord) => void>;
}

const state: DiagLogState = {
  enabled: false,
  filePath: DIAG_LOG_DEFAULT_PATH,
  markerPath: join(dirname(DIAG_LOG_DEFAULT_PATH), RUN_MARKER_FILE_NAME),
  maxFileBytes: DIAG_LOG_MAX_FILE_BYTES,
  maxRotatedFiles: DIAG_LOG_MAX_ROTATED_FILES,
  currentBytes: -1,
  dropped: 0,
  listeners: new Set(),
};

export function getDiagLogPath(): string {
  return state.filePath;
}

export function isDiagLogEnabled(): boolean {
  return state.enabled;
}

/** Number of events dropped by a failed write since the log was enabled. */
export function getDiagDroppedCount(): number {
  return state.dropped;
}

/**
 * Subscribe to every record that is actually written. K4 uses this to forward
 * business failures to error reporting without re-deriving them. Returns an
 * unsubscribe function. Listeners are isolated: one throwing listener never
 * affects the write or the other listeners.
 */
export function onDiagEvent(listener: (record: DiagLogRecord) => void): () => void {
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Turn the writer on and install the admin request observer. Idempotent: a
 * second call keeps the first configuration.
 */
export function enableDiagLog(options: DiagLogOptions = {}): void {
  if (state.enabled) return;
  const filePath = options.filePath ?? DIAG_LOG_DEFAULT_PATH;
  const maxRotatedFiles = clampInteger(options.maxRotatedFiles, DIAG_LOG_MAX_ROTATED_FILES, 0, 10);
  state.filePath = filePath;
  state.markerPath = join(dirname(filePath), RUN_MARKER_FILE_NAME);
  state.maxFileBytes = clampInteger(options.maxFileBytes, DIAG_LOG_MAX_FILE_BYTES, 1024, 64 * 1024 * 1024);
  state.maxRotatedFiles = maxRotatedFiles;
  state.currentBytes = -1;
  state.dropped = 0;
  state.enabled = true;
  setAdminRequestObserver(recordAdminRequestFailure);
  // POO-479: route the turn runtime's leaf-bridge events into this log (see
  // turn-runtime-diag.ts for why the worker cannot import this module).
  // POO-568: the microcompact transform failure rides the same vocabulary
  // with the fixed machine token hook='microcompact' — the diag event names
  // stay a closed list; the dedicated name only exists on the worker's
  // stderr branch. POO-568 review P2-1: the estimate calibration/fallback
  // notes are informational records (turn_runtime_estimate_note), NOT
  // hook failures — a first-request fallback must not land as a fake
  // turn_runtime_hook_failed line.
  setTurnRuntimeDiagWriter(event => {
    if (event.event === 'turn_runtime_hook_failed') {
      writeDiagEvent({ event: 'turn_runtime_hook_failed', hook: event.hook, reason: event.reason });
      return;
    }
    if (event.event === 'microcompact_failed') {
      writeDiagEvent({ event: 'turn_runtime_hook_failed', hook: 'microcompact', reason: event.reason });
      return;
    }
    writeDiagEvent({
      event: 'turn_runtime_estimate_note',
      kind: event.event === 'microcompact_estimate_calibrated' ? 'calibrated' : 'fallback',
      reason: event.reason,
    });
  });
}

/** Turn the writer off, uninstall the observer and forget the configuration. */
export function disableDiagLog(): void {
  setAdminRequestObserver(null);
  setTurnRuntimeDiagWriter(null);
  state.enabled = false;
  state.filePath = DIAG_LOG_DEFAULT_PATH;
  state.markerPath = join(dirname(DIAG_LOG_DEFAULT_PATH), RUN_MARKER_FILE_NAME);
  state.maxFileBytes = DIAG_LOG_MAX_FILE_BYTES;
  state.maxRotatedFiles = DIAG_LOG_MAX_ROTATED_FILES;
  state.currentBytes = -1;
  state.dropped = 0;
  // Pending coalescing state is dropped with the configuration: a fresh
  // enable starts with clean buckets and a fresh budget (POO-255).
  resetDiagCoalesceState();
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function recordAdminRequestFailure(observation: AdminRequestFailureObservation): void {
  try {
    // POO-343 review (P1-1): the client-error mirror's own failures are the
    // sink's background traffic, not "the request that went wrong for the
    // user". They must not enter the recent-failure ring (50 mirror failures
    // during an incident would evict the real failures, and the feedback
    // preview would offer the mirror's request id), and the sink already
    // writes its own dedicated `error_event_sink_failed` record per dropped
    // batch, so the generic `admin_request_failed` record would only
    // duplicate it.
    if (observation.method.toUpperCase() === 'POST' && observation.pathTemplate === CLIENT_ERRORS_PATH) return;
    // POO-437 review: the timing upload rides the same failure observer as
    // every admin request, but it is background statistics traffic, not "the
    // request that went wrong for the user" — offline it would emit one
    // record per turn and evict real failures from the 50-entry ring. The
    // sink stays silent on its failures by design (drop, never retry), so
    // like the client-error mirror's POSTs it is excluded wholesale.
    if (observation.method.toUpperCase() === 'POST' && observation.pathTemplate === CLIENT_TIMINGS_PATH) return;
    recordRecentAdminFailure(observation);
    writeDiagEvent({ event: 'admin_request_failed', ...observation });
  } catch {
    // Observation is best-effort; it must never surface to the request path.
  }
}

/**
 * Write one event. No-op while disabled; drops the event on any failure.
 *
 * POO-255: for the `COALESCE_KEY_FIELDS` families the record first goes
 * through the coalescing gate — the signature is derived from the ALREADY
 * whitelisted-and-scrubbed field values, so what is folded never differs
 * from what would have been written.
 */
export function writeDiagEvent(input: DiagEventInput): void {
  if (!state.enabled) return;
  try {
    const record: DiagLogRecord = { ts: new Date().toISOString(), event: input.event };
    for (const field of EVENT_FIELDS[input.event]) {
      const value = coerceDiagField((input as Record<string, unknown>)[field]);
      if (value !== undefined) record[field] = value;
    }
    writeFilteredRecord(record);
  } catch {
    state.dropped += 1;
  }
}

/** One filtered record: straight to disk, or through the coalescing gate. */
function writeFilteredRecord(record: DiagLogRecord): void {
  const keyFields = COALESCE_KEY_FIELDS[record.event as keyof typeof COALESCE_KEY_FIELDS];
  const successOnly = COALESCE_SUCCESS_ONLY_FAMILIES.has(record.event) && record.ok !== true;
  if (!keyFields || successOnly) {
    // Not a coalescable record (or a failure of a success-only family) —
    // every such record lands verbatim.
    appendAndNotify(record);
    return;
  }
  coalesceRecord(record, keyFields);
}

function appendAndNotify(record: DiagLogRecord): void {
  appendLine(`${JSON.stringify(record)}\n`);
  notify(record);
}

/** `event` + the JSON of the whitelisted key fields' scrubbed values. */
function coalesceSignatureOf(record: DiagLogRecord, keyFields: readonly string[]): string {
  return `${record.event}|${JSON.stringify(keyFields.map(field => record[field]))}`;
}

/** The per-family virtual overflow bucket key of one event. */
function budgetOverflowKeyOf(event: string): string {
  return `${COALESCE_BUDGET_OVERFLOW_KEY}:${event}`;
}

function isBudgetOverflowKey(key: string): boolean {
  return key.startsWith(`${COALESCE_BUDGET_OVERFLOW_KEY}:`);
}

/**
 * POO-255 folding rules: within a 60s window per signature the first
 * `COALESCE_PASS_THROUGH` records land verbatim; the rest only bump the
 * bucket's `suppressed` counter (keeping the latest record as the
 * representative). Separately, each coalescable family consumes a budget of
 * `COALESCE_GLOBAL_BUDGET` records per 60s window of its own — arrivals past
 * that family budget go into the family's `__budget_overflow__:<event>`
 * bucket even if their own signature still had pass-through allowance left.
 * An explicit flush (reader/shutdown) writes pending closures but resets
 * neither windows nor budgets, so page polling cannot defeat anti-flooding;
 * a rolled budget window and a sweep over too many buckets close out the
 * records they drop instead of discarding them.
 */
function coalesceRecord(record: DiagLogRecord, keyFields: readonly string[]): void {
  const now = Date.now();
  // A stale budget window opens fresh rather than staying exhausted forever;
  // the overflow closures land before the reset so their counts are never
  // lost to the roll.
  if (now - coalesceState.budgetWindowStart >= COALESCE_WINDOW_MS) {
    flushBudgetOverflowBuckets(now);
    coalesceState.budgetWindowStart = now;
    coalesceState.budgetUsedByEvent.clear();
  }
  // Dead buckets (expired signature windows) must not accumulate forever.
  if (coalesceState.buckets.size > COALESCE_BUCKET_SWEEP_THRESHOLD) {
    evictExpiredBuckets(now);
  }
  // POO-255: the budget is PER EVENT FAMILY — one family's spike cannot
  // starve another family's first records.
  if ((coalesceState.budgetUsedByEvent.get(record.event) ?? 0) >= COALESCE_GLOBAL_BUDGET) {
    const overflowKey = budgetOverflowKeyOf(record.event);
    let overflow = coalesceState.buckets.get(overflowKey);
    if (!overflow) {
      overflow = { windowStart: now, passedThrough: 0, suppressed: 0, latest: record };
      coalesceState.buckets.set(overflowKey, overflow);
    }
    overflow.suppressed += 1;
    overflow.latest = record;
    return;
  }

  const signature = coalesceSignatureOf(record, keyFields);
  let bucket = coalesceState.buckets.get(signature);
  if (!bucket) {
    bucket = { windowStart: now, passedThrough: 0, suppressed: 0, latest: record };
    coalesceState.buckets.set(signature, bucket);
  } else if (now - bucket.windowStart >= COALESCE_WINDOW_MS) {
    // The signature's window expired while more failures kept arriving:
    // close it out before the new window opens.
    flushBucket(bucket, now);
  }

  if (bucket.passedThrough < COALESCE_PASS_THROUGH) {
    appendAndNotify(record);
    bucket.passedThrough += 1;
    bucket.latest = record;
    coalesceState.budgetUsedByEvent.set(record.event, (coalesceState.budgetUsedByEvent.get(record.event) ?? 0) + 1);
  } else {
    bucket.suppressed += 1;
    bucket.latest = record;
  }
}

/**
 * Write ONE closure record for a bucket that suppressed something — the
 * latest representative plus `suppressedCount` — and zero the counter. The
 * closure record does NOT re-enter coalescing (and does not consume budget):
 * it is appended directly. Never throws.
 */
function appendBucketClosure(bucket: DiagCoalesceBucket): void {
  if (bucket.suppressed <= 0) return;
  const closure = { ...bucket.latest, suppressedCount: bucket.suppressed } as DiagLogRecord;
  try {
    appendAndNotify(closure);
  } catch {
    state.dropped += 1;
  }
  bucket.suppressed = 0;
}

/**
 * Close out a signature bucket whose window expired: write its closure and
 * reset it for a fresh window.
 */
function flushBucket(bucket: DiagCoalesceBucket, now: number): void {
  appendBucketClosure(bucket);
  bucket.passedThrough = 0;
  bucket.windowStart = now;
}

/** Write the per-family overflow closures and drop the overflow buckets. */
function flushBudgetOverflowBuckets(now: number): void {
  for (const [key, bucket] of coalesceState.buckets) {
    if (isBudgetOverflowKey(key)) {
      appendBucketClosure(bucket);
      coalesceState.buckets.delete(key);
    }
  }
}

/** Delete every signature bucket whose window expired, writing its pending
 * closure first. Keeps live buckets and never touches the budget. */
function evictExpiredBuckets(now: number): void {
  for (const [key, bucket] of coalesceState.buckets) {
    if (!isBudgetOverflowKey(key) && now - bucket.windowStart >= COALESCE_WINDOW_MS) {
      appendBucketClosure(bucket);
      coalesceState.buckets.delete(key);
    }
  }
}

/**
 * Close out pending failure records now: each bucket with suppressed records
 * writes exactly one closure record. Used by `readDiagTail`, `endDiagRun`
 * and exported for callers that need the tail to be complete without reading
 * it. POO-255: this is a flush, not a reset — signature windows, their
 * pass-through allowance and the per-family budgets stay untouched (a
 * diagnostics page polling must not defeat the anti-flooding state); only
 * buckets whose window has already expired, and the consumed overflow
 * buckets, are dropped afterwards. Never throws.
 */
export function flushCoalescedDiagEvents(): void {
  const now = Date.now();
  for (const bucket of coalesceState.buckets.values()) {
    appendBucketClosure(bucket);
  }
  for (const [key, bucket] of coalesceState.buckets) {
    if (isBudgetOverflowKey(key) || now - bucket.windowStart >= COALESCE_WINDOW_MS) {
      coalesceState.buckets.delete(key);
    }
  }
}

/** Test seam: forget every bucket and the budget without flushing. */
export function resetDiagCoalesceStateForTests(): void {
  resetDiagCoalesceState();
}

/** Test seam: bucket count (excluding the per-family overflow buckets), total
 * suppressed records, and the per-family budget consumption of the current
 * window (`budgetUsed` is the total across families). */
export function getDiagCoalesceStatsForTests(): {
  buckets: number;
  suppressed: number;
  budgetUsed: number;
  budgetUsedByEvent: Record<string, number>;
} {
  let buckets = 0;
  let suppressed = 0;
  for (const [key, bucket] of coalesceState.buckets) {
    suppressed += bucket.suppressed;
    if (!isBudgetOverflowKey(key)) buckets += 1;
  }
  const budgetUsedByEvent: Record<string, number> = {};
  let budgetUsed = 0;
  for (const [event, used] of coalesceState.budgetUsedByEvent) {
    budgetUsedByEvent[event] = used;
    budgetUsed += used;
  }
  return { buckets, suppressed, budgetUsed, budgetUsedByEvent };
}

function notify(record: DiagLogRecord): void {
  for (const listener of state.listeners) {
    try {
      listener(record);
    } catch {
      // A listener cannot be allowed to break logging.
    }
  }
}

function appendLine(line: string): void {
  mkdirSync(dirname(state.filePath), { recursive: true });
  const bytes = Buffer.byteLength(line, 'utf8');
  if (state.currentBytes < 0) {
    state.currentBytes = existsSync(state.filePath) ? statSync(state.filePath).size : 0;
  }
  if (state.currentBytes > 0 && state.currentBytes + bytes > state.maxFileBytes) {
    rotate();
  }
  appendFileSync(state.filePath, line, 'utf8');
  state.currentBytes += bytes;
}

function rotate(): void {
  const { filePath, maxRotatedFiles } = state;
  if (maxRotatedFiles === 0) {
    // No history kept: the live file is simply started over.
    rmSync(filePath, { force: true });
    state.currentBytes = 0;
    return;
  }
  for (let index = maxRotatedFiles; index >= 1; index -= 1) {
    const source = index === 1 ? filePath : `${filePath}.${index - 1}`;
    if (!existsSync(source)) continue;
    const target = `${filePath}.${index}`;
    rmSync(target, { force: true });
    renameSync(source, target);
  }
  state.currentBytes = 0;
}

/**
 * Last `maxLines` records, oldest first, spanning rotated files when the live
 * file is shorter. Intended for the feedback package (K3) and the diagnostics
 * page. Returns an empty list on any read failure.
 *
 * POO-255: the reader triggers the coalescing flush first, so a tail taken
 * for support/feedback always closes out pending failure windows.
 */
export function readDiagTail(maxLines = 200): string[] {
  flushCoalescedDiagEvents();
  const limit = clampInteger(maxLines, 200, 1, 10_000);
  const lines: string[] = [];
  try {
    for (let index = 0; index <= state.maxRotatedFiles && lines.length < limit; index += 1) {
      const file = index === 0 ? state.filePath : `${state.filePath}.${index}`;
      if (!existsSync(file)) break;
      const fileLines = readFileSync(file, 'utf8').split('\n').filter(line => line.length > 0);
      if (fileLines.length === 0) continue;
      lines.unshift(...fileLines.slice(-(limit - lines.length)));
    }
  } catch {
    return [];
  }
  return lines;
}

/**
 * Mark this run as started and report how the previous run ended.
 *
 * The marker file survives crashes, force quits and power loss (none of them
 * reach `will-quit`), while `endDiagRun` removes it on a clean exit. The
 * absence of a marker with an existing log therefore means a clean exit.
 */
export function beginDiagRun(): { prevRunExit: DiagPrevRunExit; lastStartAt?: string } {
  if (!state.enabled) return { prevRunExit: 'first_run' };
  try {
    mkdirSync(dirname(state.filePath), { recursive: true });
    let lastStartAt: string | undefined;
    if (existsSync(state.markerPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(state.markerPath, 'utf8'));
        const startedAt = (parsed as { startedAt?: unknown }).startedAt;
        if (typeof startedAt === 'string') lastStartAt = startedAt;
      } catch {
        // An unparsable marker still proves the previous run never ended cleanly.
      }
      writeMarker();
      return { prevRunExit: 'abnormal', ...(lastStartAt ? { lastStartAt } : {}) };
    }
    const prevRunExit: DiagPrevRunExit = existsSync(state.filePath) ? 'clean' : 'first_run';
    writeMarker();
    return { prevRunExit };
  } catch {
    return { prevRunExit: 'first_run' };
  }
}

function writeMarker(): void {
  writeFileSync(state.markerPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, 'utf8');
}

/**
 * Record the clean exit and remove the marker so the next start does not
 * report an abnormal exit. Safe to call more than once.
 *
 * POO-255: closes out pending coalescing windows first, so the shutdown
 * record is preceded by every failure's closure line.
 */
export function endDiagRun(reason: string): void {
  if (!state.enabled) return;
  try {
    flushCoalescedDiagEvents();
    writeDiagEvent({ event: 'app_clean_shutdown', reason });
  } catch {
    // Never surfaces.
  }
  try {
    rmSync(state.markerPath, { force: true });
  } catch {
    // The next run will report a false abnormal exit; harmless.
  }
}

/**
 * Enable the log, write the start record and report an abnormal previous exit.
 * Single entry point for the Electron main process; returns how the previous
 * run ended so the caller can act on it.
 */
export function startDiagRun(app: DiagAppInfo, options: DiagLogOptions = {}): { prevRunExit: DiagPrevRunExit; lastStartAt?: string } {
  enableDiagLog(options);
  const run = beginDiagRun();
  writeDiagEvent({ event: 'app_start', ...app, prevRunExit: run.prevRunExit });
  if (run.prevRunExit === 'abnormal') {
    writeDiagEvent({ event: 'app_prev_run_abnormal_exit', lastStartAt: run.lastStartAt });
  }
  return run;
}
