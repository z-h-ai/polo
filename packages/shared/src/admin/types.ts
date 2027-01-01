import type { z } from 'zod';
import type { AppRuntimeStartInput, BillingRuntimeUsageInput, BillingRuntimeFinishInput, BillingRuntimeAdmissionInput, billingAssistantSettlementResponseSchema, billingRuntimeAdmissionResponseSchema, billingRuntimeRequestResponseSchema } from './billing-runtime-contract';
// POO-196: the project-context surface puts stable `pc_*` codes on the wire.
// They join the AdminErrorCode union by type so AdminError can carry them
// verbatim — the generated contract (project-context-contract.ts) stays the
// single source of truth for the code list.
import type { PcEditLeaseDto, PcErrorCode } from './project-context-contract.ts';
import type { ProjectErrorCode } from './project-contract.ts';
import type { MyAppIconSpec } from './project-contract.ts';
import type { ProjectSkillsErrorCode } from './project-skills-contract.ts';
// POO-305: the project-prompts surface puts stable `pprompt_*` codes on the
// wire (owned by the generated contract). Same registration pattern as
// `pskill_*` — they join the AdminErrorCode union by type so AdminError can
// carry them verbatim.
import type { ProjectPromptsErrorCode } from './project-prompts-contract.ts';
// POO-496: the project-automations surface puts stable `pauto_*` codes on the
// wire (owned by the generated contract). Same registration pattern as
// `pskill_*` — they join the AdminErrorCode union by type so AdminError can
// carry them verbatim; the type rides the zod-free mirror leaf (contract-codes).
import type { ProjectAutomationsErrorCode } from './contract-codes';
// POO-196 追加轮: the client-enterprise surface puts its own stable codes on
// the wire (unprefixed, owned by the generated contract). Same registration
// pattern as `pc_*` — they join the AdminErrorCode union by type so AdminError
// can carry them; the ADMIN_ERROR_CODES passthrough set spreads the same list.
import type { ClientEnterpriseErrorCode } from './client-enterprise-contract.ts';
import type { LlmConnection } from '../config/llm-connections.ts';
export type {
  CreatorArtifact,
  CreatorArtifactCapability,
  CreatorArtifactCatalogPage,
  CreatorArtifactDetail,
  CreatorArtifactManagerVersion,
  CreatorArtifactVersion,
  CreatorSkillDownloadGrant,
  CreatorSkillSafetyStatus,
  CreatorSkillUploadGrant,
  CreateCreatorArtifactInput,
  CreateCreatorArtifactVersionInput,
  SkillArchivePolicy,
  SkillValidationIssue,
  SkillVersionMetadata,
} from '../creator-skills/types.ts';
import type {
  LocalAppArchitecture,
  LocalAppPlatform,
  LocalAppRuntimeKind,
} from '../protocol/local-apps.ts';

export interface AdminUser {
  id: string;
  username: string;
  displayName: string | null;
  /** POO-487: account-level avatar URL (absent on old servers → null). */
  avatarUrl: string | null;
  role: string;
  groupIds: string[];
}

export interface AdminLoginResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: AdminUser;
}

export interface AdminAuthConfig {
  phoneAuthEnabled: boolean;
  /**
   * POO-338: whether the deployment offers the desktop browser-login flow at
   * all. Off (the default) means the desktop never shows 通过浏览器登录 and
   * keeps its existing verification-code/password forms. Read from the same
   * public config endpoint as `phoneAuthEnabled`.
   */
  browserLoginEnabled: boolean;
  /**
   * POO-408 (POO-194 route A): capability discovery versions carried by the
   * same public config endpoint. A field's absence in a validated old config
   * means the deployment predates that contract and the client must keep the
   * legacy behaviour; a positive integer advertises contract v1. Interface
   * discovery only — never an authorization grant.
   */
  assistantPreparationVersion?: number;
  assistantRecoveryVersion?: number;
  assistantSettlementVersion?: number;
}

/**
 * POO-409 W1: the negotiated assistant billing contracts of one deployment,
 * derived from the auth-config capability versions. `preparation` = the
 * single-round-trip combined prepare; `recovery` = the server owns offline
 * recovery of an unknown prepare outcome (which alone unlocks the delayed
 * `admitted/` journal timing); `settlement` = the single-round-trip settle.
 */
export interface AssistantBillingCapabilities {
  preparation: boolean;
  recovery: boolean;
  settlement: boolean;
}

/** POO-408: the deterministic start refusal receipt of THIS attempt. */
export interface AssistantPreparationRejection {
  runId: string;
  requestId: string;
  phase: 'start_rejected';
}

export interface AdminPhoneAuthChallengeConfig {
  type: 'browser_redirect';
  issuerUrl: string;
}

/**
 * POO-338: the desktop browser-login flow (polo-admin POL-357). The desktop
 * holds TWO independent random secrets — `flowId` (which names the flow
 * publicly, in the browser URL) and `pollToken` (which never leaves this
 * response). Only their SHA-256 digests are stored server-side; presenting
 * BOTH at poll time is what consumes the flow and mints the session, so the
 * authorize URL alone can never log anyone in.
 */
/**
 * POO-401: the desktop's UI language, forwarded to the server so the browser
 * login page renders in the same language the user chose in the app. Anything
 * non-Chinese maps to `en` at the call site; the server only ever sees these
 * two values.
 */
export type AdminDesktopLoginLang = 'zh' | 'en'

export interface AdminDesktopLoginInitInput {
  /** POO-401: optional UI language; absent means the historical empty body. */
  lang?: AdminDesktopLoginLang
}

export interface AdminDesktopLoginInitResponse {
  flowId: string;
  pollToken: string;
  /** Absolute URL of the browser consent page for THIS flow. */
  authorizeUrl: string;
  /** Server-advised poll cadence (ms). */
  pollIntervalMs: number;
  /** ISO instant when the flow stops being consentable. */
  expiresAt: string;
}

export interface AdminDesktopLoginPollInput {
  flowId: string;
  pollToken: string;
}

/**
 * The closed poll vocabulary. `pending` keeps polling; `denied` and `expired`
 * are terminal (the renderer surfaces retry copy); `ready` carries the EXACT
 * login body of the password login (`AdminLoginResponse`) — the minted
 * session is indistinguishable from a password-login session downstream, so
 * the consumer chain (token storage, connection sync) is reused verbatim.
 */
export type AdminDesktopLoginPollResponse =
  | { status: 'pending' | 'denied' | 'expired'; pollIntervalMs?: number }
  | ({ status: 'ready' } & AdminLoginResponse);

export interface SendPhoneAuthCodeInput {
  phone: string;
  challengeToken: string;
}

export interface SendPhoneAuthCodeResponse {
  accepted: boolean;
  expiresIn: number;
  resendAfter: number;
}

export interface VerifyPhoneAuthCodeInput {
  phone: string;
  code: string;
}

export interface AdminPhoneAuthResponse extends AdminLoginResponse {
  isNewUser: boolean;
}

export interface SetAdminPasswordInput {
  password: string;
}

export interface SetAdminPasswordResponse {
  success: boolean;
}

export interface AdminRefreshResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export type AdminValidateResponse =
  | {
      valid: true;
      user: AdminUser;
      configVersion: string | null;
    }
  | {
      valid: false;
      /** POO-314: the server's machine code for the negative verdict (e.g.
       * `token_expired`). Absent on an undiagnosed refusal. */
      code?: string;
    };

export interface AdminLlmConnection extends LlmConnection {
  endpoint?: string;
  apiKey?: string | AdminTransitEncryptedApiKey;
  key?: string;
  credentials?: {
    apiKey?: string | AdminTransitEncryptedApiKey;
    key?: string;
  };
}

export interface AdminTransitEncryptedApiKey {
  alg: string;
  iv: string;
  ciphertext: string;
  tag: string;
}

export interface AdminLlmConnectionsResponse {
  browserPolicy?: import("./browser-policy-contract").BrowserPolicy;
  /** Admin rollout switch for the browser fast decider (POO-113). Absent = enabled. */
  browserFastDecider?: { enabled: boolean };
  /**
   * POO-435 / POL-398: optional backend thinking policy. Leniently parsed by
   * the consumer (`parseThinkingPolicy`) — an absent, malformed or
   * wrong-versioned field counts as "no policy" and the client falls back to
   * its built-in default thinking level.
   */
  thinkingPolicy?: import("../agent/thinking-levels").ThinkingPolicy;
  /**
   * POO-533: optional delegate policy (the per-space tier opening + defaults
   * + pricing evaluated at deploy time). Leniently parsed by the consumer
   * (`parseDelegatePolicy`) — an absent, malformed or wrong-versioned field
   * counts as "no policy" and the delegate tool never registers.
   */
  delegatePolicy?: import("./delegate-policy").ResolvedDelegatePolicy;
  /**
   * POO-568: optional compaction-automation switch (large-output envelope +
   * pressure-triggered microcompact). Leniently parsed by the consumer
   * (`parseCompactionAutomation`) — only the literal `true` enables it; an
   * absent or malformed field stays off (fail closed, 运营不配即关).
   */
  compactionAutomation?: boolean;
  /**
   * POO-260 U-C1: optional personal-memory operational switch (memory app
   * card + every memory entry point). Leniently parsed by the consumer
   * (`parsePersonalMemory`) — only the literal `true` enables it; an absent
   * or malformed field stays off (fail closed, 运营不配即关). Backward
   * compatible: an older admin never sends the field, which parses as off.
   */
  personalMemory?: boolean;
  /**
   * POO-611: optional official sub-agents roster delivered alongside the
   * compute configuration. Leniently parsed by the consumer
   * (`parseOfficialSubAgents`) — an absent or malformed field counts as "not
   * configured" (cache written empty, built-in roster applies); wrong-versioned
   * deliveries land `unsupported_version`; entries are validated one by one
   * and bad ones are dropped, so one broken entry never takes down the rest.
   */
  officialSubAgents?: import('./official-sub-agents').OfficialSubAgentsDelivery;
  /** Server-authorized space owning these dedicated compute credentials. */
  productSpaceId?: string;
  configVersion: string;
  connections: AdminLlmConnection[];
  defaultConnection: string | null;
}

export type OrganizationType = 'enterprise_workspace' | 'creator_space';
export interface CreatorAppPublicationInput {
  organizationId: string;
  appId?: string;
  releaseId?: string;
  name: string;
  visibility: 'all_members';
  mode: 'website' | 'upload';
  websiteUrl?: string;
  /** Base64-encoded final, platform-owned ZIP; never a creator manifest. */
  bundleBase64?: string;
  checksum?: string;
  sizeBytes?: number;
}

export interface CreatorAppPublicationResponse {
  appId: string;
  releaseId: string;
  version: string;
  status: 'draft' | 'published';
  checksum?: string;
  sizeBytes?: number;
}
export interface AdminPlatformApp { id: string; organizationId: string; name: string; deliveryMode: 'remote_url' | 'local_bundle'; }
export interface AdminPlatformRelease { id: string; appId: string; version: string; }
export interface AdminSignedUpload { url: string; method: 'PUT'; headers?: Record<string, string>; }
export interface AdminPlatformReleaseInput {
  version: string;
  runtime: 'static' | 'python' | 'js';
  checksum: string;
  sizeBytes: number;
  platform: 'any';
  arch: 'any';
}
export type OrganizationRole = 'owner' | 'manager' | 'member';
export type OrganizationStatus = 'active' | 'suspended';
export type OrganizationMembershipStatus = 'active' | 'suspended' | 'removed';
export type OrganizationJoinStatus =
  | 'active'
  | 'cancelled'
  | 'revoked'
  | 'expired'
  | 'exhausted'
  | 'unavailable';

export interface Organization {
  id: string;
  type: OrganizationType;
  name: string;
  purpose: string;
  visibility?: 'private';
  status?: OrganizationStatus;
  createdAt?: string;
  updatedAt?: string;
}

export interface OrganizationMembership {
  id: string;
  organizationId?: string;
  userId?: string;
  role: OrganizationRole;
  status: OrganizationMembershipStatus;
  joinedAt?: string;
  updatedAt?: string;
}

export interface OrganizationSummary extends Organization {
  membership: OrganizationMembership;
  memberCount: number;
}

export interface CreateOrganizationInput {
  type: OrganizationType;
  name: string;
  purpose: string;
  idempotencyKey: string;
}

export interface CreateOrganizationResponse {
  organization: Organization;
  membership: OrganizationMembership;
  replayed: boolean;
}

export interface ListOrganizationsResponse {
  organizations: OrganizationSummary[];
}

export type CatalogAppDeliveryMode = 'remote_url' | 'local_bundle' | 'resolve_launch';

export interface AppReleaseSummary {
  id?: string;
  version: string;
  runtime: LocalAppRuntimeKind;
  /** Legacy Catalogs may include a URL; current POL-52 issues one on demand. */
  downloadUrl?: string;
  checksum: string;
  sizeBytes: number;
  platform?: LocalAppPlatform;
  arch?: LocalAppArchitecture;
}

export interface AppReleaseDownload {
  releaseId: string;
  downloadUrl: string;
  expiresAt: string;
  checksum: string;
  sizeBytes: number;
  runtime: LocalAppRuntimeKind;
  platform?: LocalAppPlatform;
  arch?: LocalAppArchitecture;
}

export interface CatalogApp {
  id: string;
  /** ProductSpace Catalog identity. Present for the unified member Catalog. */
  catalogEntryId?: string;
  artifactInstanceId?: string;
  catalogVersion?: {
    versionId: string;
    version: string;
    checksum?: string;
  };
  /** All authoritative distribution sources; never inferred from the name. */
  sourceNames?: string[];
  unavailableReason?: string;
  organizationId: string;
  name: string;
  description: string;
  iconUrl?: string;
  /** POO-538 (Q13-A): fixed-library icon spec of a published member app;
   * absent/malformed specs render the letter fallback tile. */
  icon?: MyAppIconSpec;
  creatorName?: string;
  deliveryMode: CatalogAppDeliveryMode;
  remoteUrl?: string;
  currentRelease?: AppReleaseSummary;
  permissions?: string[];
  sortOrder: number;
  /**
   * Added locally when an app disappears from a refreshed catalog. Retaining
   * the lightweight metadata lets the client explain why an installed app can
   * no longer be launched without silently deleting it.
   */
  availability?: 'available' | 'withdrawn' | 'unavailable';
  /**
   * Normalized RAW authoritative sources of the Catalog entry this app was
   * projected from. The UI-facing `sourceNames` above is a display
   * projection (deduped names); operation identities seal THESE sources so
   * Main can prove them against its captured authority binding.
   */
  catalogSources?: ReadonlyArray<{ kind: string; name?: string; circleId?: string }>;
  /**
   * RAW Catalog availability of the authoritative entry (including
   * 'withdrawn' for retained tombstones). The effective `availability` above
   * is intentionally lossy ('blocked' collapses into 'unavailable'), so
   * operation identities seal THIS value instead.
   */
  rawAvailability?: 'available' | 'unavailable' | 'blocked' | 'withdrawn';
}

export interface AppCatalogResponse {
  appConfigVersion: string;
  apps: CatalogApp[];
}

export type AppCatalogFetchResult =
  | { notModified: true }
  | ({ notModified: false } & AppCatalogResponse);

export interface AppCatalogCacheEntry extends AppCatalogResponse {
  accountId: string;
  organizationId: string;
  authorizationStatus: 'authorized' | 'denied';
  syncedAt: number;
  /**
   * Withdrawn apps are bounded independently from the 10,000 currently visible
   * Catalog entries so a full directory cannot erase local/recent references.
   */
  withdrawnApps?: CatalogApp[];
  /**
   * Last releases whose version strings passed the client SemVer contract.
   * This is deliberately separate from the latest catalog payload so a bad
   * server version cannot erase a previously actionable update.
   */
  trustedReleases?: Record<string, AppReleaseSummary>;
  warnings?: Array<{
    code: 'invalid_semver';
    catalogAppId: string;
  }>;
}

export interface DeniedCatalogApp extends Pick<
  CatalogApp,
  | 'id'
  | 'organizationId'
  | 'name'
  | 'description'
  | 'iconUrl'
  | 'creatorName'
  | 'deliveryMode'
  | 'sortOrder'
  // Non-secret stable UI identity: retained so the frozen restricted view
  // can key/address rows (live vs withdrawn) without exposing any delivery
  // capability.
  | 'catalogEntryId'
  | 'artifactInstanceId'
  | 'sourceNames'
> {
  availability: 'unavailable';
}

/**
 * Renderer-safe representation of a denied Catalog.
 *
 * Delivery URLs, release checksums, permissions, and trusted release metadata
 * are deliberately absent while the scope remains available for status,
 * logs, stop, and uninstall operations.
 */
export interface DeniedAppCatalogSnapshot {
  accountId: string;
  organizationId: string;
  appConfigVersion: string;
  authorizationStatus: 'denied';
  syncedAt: number;
  apps: DeniedCatalogApp[];
  withdrawnApps?: DeniedCatalogApp[];
}

export type AppCatalogSyncResult =
  | {
      success: true;
      catalog: AppCatalogCacheEntry;
      source: 'network' | 'cache';
      refreshed: boolean;
      accessMode: 'online' | 'offline' | 'denied';
      warningCode?: string;
      warning?: string;
    }
  | {
      success: false;
      errorCode: string;
      message: string;
      status?: number;
      /**
       * Explicit Catalog scope denial may return the sanitized last trusted
       * cache so a fresh renderer can expose local data-management actions.
       */
      catalog?: DeniedAppCatalogSnapshot;
      accessMode?: 'denied';
    };

export interface OrganizationJoinPreview {
  organization: Organization;
  join: {
    kind: 'invitation' | 'join_link';
    effectiveStatus: OrganizationJoinStatus;
    expiresAt: string | null;
    usesRemaining: number | null;
    requiresPhoneMatch: boolean;
  };
}

export interface AcceptOrganizationJoinResponse {
  membership: OrganizationMembership & {
    organizationId: string;
    userId: string;
  };
  replayed: boolean;
}

export interface OrganizationMember {
  id: string;
  role: OrganizationRole;
  status: Exclude<OrganizationMembershipStatus, 'removed'>;
  joinedAt: string;
  updatedAt: string;
  user: {
    id: string;
    username: string;
    displayName: string | null;
    phone?: string | null;
  };
}

export interface OrganizationInvitation {
  id: string;
  targetPhone: string | null;
  status: string;
  effectiveStatus: Exclude<OrganizationJoinStatus, 'revoked' | 'unavailable'>;
  maxUses: number;
  useCount: number;
  expiresAt: string;
  cancelledAt?: string | null;
  createdAt: string;
  createdByUserId?: string;
}

export interface CreateOrganizationInvitationInput {
  targetPhone?: string;
  expiresAt?: string;
  maxUses?: number;
}

export interface CreateOrganizationInvitationResponse {
  invitation: OrganizationInvitation;
  token: string;
}

export interface OrganizationJoinLink {
  id: string;
  status: string;
  effectiveStatus?: OrganizationJoinStatus;
  maxUses: number | null;
  useCount: number;
  expiresAt: string | null;
  createdAt?: string;
  revokedAt?: string | null;
}

export interface CreateOrganizationJoinLinkInput {
  expiresAt?: string | null;
  maxUses?: number | null;
}

export interface CreateOrganizationJoinLinkResponse {
  joinLink: OrganizationJoinLink;
  token: string;
}

export interface UpdateOrganizationMemberInput {
  role?: 'manager' | 'member';
  status?: 'active' | 'suspended';
  reason?: string;
}

export type PhoneAuthErrorCode =
  | 'phone_auth_disabled'
  | 'invalid_phone'
  | 'verification_code_invalid'
  | 'verification_code_expired'
  | 'verification_attempts_exceeded'
  | 'phone_not_registered'
  | 'sms_rate_limited'
  | 'sms_send_failed'
  | 'phone_auth_configuration_error'
  | 'invalid_credentials';

/**
 * POO-223 (OBS-ERR-01): stable codes for failures that happen on this machine,
 * not on the server. The renderer picks copy by code and the diagnostic log
 * records the same identifier. Never sent over the wire; registered in
 * AdminClient.ADMIN_ERROR_CODES only so the passthrough set stays complete.
 */
export const LOCAL_ADMIN_ERROR_CODES = {
  /** Credential file exists but cannot be read/decrypted; a write was refused. */
  credentialStoreUnreadable: 'LOCAL_CREDENTIAL_STORE_UNREADABLE',
  /** Credential file could not be written (disk, permission, I/O). */
  credentialWriteFailed: 'LOCAL_CREDENTIAL_WRITE_FAILED',
  /** Credential file could not be cleared or its absence verified on logout. */
  credentialDeleteFailed: 'LOCAL_CREDENTIAL_DELETE_FAILED',
  /** The previous account is still shutting down; the replacement was refused. */
  accountTransitionPending: 'account_transition_pending',
  /** A newer login/logout superseded this request; its result was dropped. */
  sessionChanged: 'SESSION_CHANGED',
} as const;

export type LocalAdminErrorCode = (typeof LOCAL_ADMIN_ERROR_CODES)[keyof typeof LOCAL_ADMIN_ERROR_CODES];

/**
 * POO-226 (OBS-FB-04): wire codes of the public feedback endpoint (polo-admin
 * POL-294, `POST /api/support/reports`). Registered so a refused submission is
 * recorded in the diagnostic log and the recent-failure ring under its real
 * code instead of the status-derived `VALIDATION_ERROR`/`SERVER_ERROR`.
 */
export const SUPPORT_REPORT_ERROR_CODES = {
  /** Per-IP / per-day / global quota hit; `details.retryAfter` and `details.window` say when and which. */
  rateLimited: 'rate_limited',
  /** Request body above the server's 512 KB ceiling. */
  payloadTooLarge: 'payload_too_large',
  /** Content-Type the endpoint does not read. */
  unsupportedMediaType: 'unsupported_media_type',
  /** Storage/backend failure on the server; retry later. */
  unavailable: 'support_report_unavailable',
  /** Server-side configuration missing; retry later. */
  configurationError: 'support_report_configuration_error',
} as const;

export type SupportReportErrorCode = (typeof SUPPORT_REPORT_ERROR_CODES)[keyof typeof SUPPORT_REPORT_ERROR_CODES];

/**
 * Which quota a `rate_limited` answer hit (POL-294 `details.window`). The
 * per-minute quota clears within a minute, the per-IP and platform-wide daily
 * ones only tomorrow, and `details.retryAfter` alone cannot tell them apart
 * in copy a user can read.
 */
export const SUPPORT_REPORT_RATE_LIMIT_WINDOWS = ['minute', 'day', 'global'] as const;
export type SupportReportRateLimitWindow = (typeof SUPPORT_REPORT_RATE_LIMIT_WINDOWS)[number];

/**
 * POO-326: wire codes of the console-handoff endpoints (polo-admin POL-353,
 * `POST /api/auth/console-handoff/issue`). Registered so the renderer and
 * server-core branch on the real code instead of a status-derived fallback.
 * `phone_verification_required` is shared with the client-enterprise contract
 * (already joined via ClientEnterpriseErrorCode and registered through its
 * spread); it is listed here as well so the handoff error surface stays in
 * one place — the Set dedupes, the union literal is identical.
 */
export const CONSOLE_HANDOFF_ERROR_CODES = {
  /** `target=enterprise` but the account has no verified phone number (403). */
  phoneVerificationRequired: 'phone_verification_required',
  /** `target=creator` but the account has no creator qualification row (403). */
  creatorQualificationRequired: 'creator_qualification_required',
  /** The desktop Bearer's source session is gone; the user must sign in again (401). */
  sourceSessionInvalid: 'source_session_invalid',
} as const;

export type ConsoleHandoffErrorCode = (typeof CONSOLE_HANDOFF_ERROR_CODES)[keyof typeof CONSOLE_HANDOFF_ERROR_CODES];

/**
 * POO-338: wire codes of the desktop browser-login endpoints (polo-admin
 * POL-357, `POST /api/auth/desktop-login/init` + `/poll`). Registered so the
 * renderer can tell "the deployment has not switched browser login on" (403
 * `browser_login_disabled`) and "too many requests" (429 `rate_limited`) apart
 * from a status-derived fallback; `desktop_login_unavailable` is the consent
 * crypto configuration failure. `flow_*` codes never reach the desktop (the
 * poll answers are a closed 200 `status` vocabulary); they are listed here so
 * the error surface stays in one place — the Set dedupes.
 */
export const DESKTOP_LOGIN_ERROR_CODES = {
  /** The deployment flag is off; the desktop must fall back to its forms (403). */
  browserLoginDisabled: 'browser_login_disabled',
  /** Per-IP issuance/poll ceiling hit (429). */
  rateLimited: 'rate_limited',
  /** Unknown/expired flow, or the consent page's decision missed the window. */
  flowInvalid: 'flow_invalid',
  /** The flow was already decided (authorized/denied/consumed). */
  flowNotReady: 'flow_not_ready',
  /** The flow's TTL elapsed. */
  flowExpired: 'flow_expired',
  /** The consenting account is disabled/suspended (403). */
  accountDisabled: 'account_disabled',
  /** The server's consent-signing secret is not configured (500). */
  desktopLoginUnavailable: 'desktop_login_unavailable',
} as const;

export type DesktopLoginErrorCode = (typeof DESKTOP_LOGIN_ERROR_CODES)[keyof typeof DESKTOP_LOGIN_ERROR_CODES];

/**
 * POO-343: wire codes of the public client-error ingest endpoint (polo-admin
 * POL-360, `POST /api/client-errors`). Registered so a refused mirror batch is
 * recorded in the diagnostic log (`error_event_sink_failed`) under its real
 * code instead of a status-derived `VALIDATION_ERROR`/`SERVER_ERROR` — the
 * same discipline as SUPPORT_REPORT_ERROR_CODES above. `rate_limited`,
 * `payload_too_large` and `unsupported_media_type` are shared spellings with
 * the feedback endpoint's codes; the Set dedupes, the union literal is
 * identical.
 */
export const CLIENT_ERRORS_ERROR_CODES = {
  /** Per-IP request ceiling hit (429). */
  rateLimited: 'rate_limited',
  /** Request body above the server's 64 KB ceiling. */
  payloadTooLarge: 'payload_too_large',
  /** Content-Type the endpoint does not read. */
  unsupportedMediaType: 'unsupported_media_type',
  /** Storage/backend failure on the server; the batch is dropped, not retried. */
  unavailable: 'client_errors_unavailable',
} as const;

export type ClientErrorsErrorCode = (typeof CLIENT_ERRORS_ERROR_CODES)[keyof typeof CLIENT_ERRORS_ERROR_CODES];

/**
 * POO-343 review (P1-1): the mirror route in one place. The admin client posts
 * here, and both the feedback-flow exclusion (`latestFailedRequestId`) and the
 * diag-log filter that keeps mirror failures out of the recent-failure ring
 * match against it — one literal, three consumers, no drift.
 */
export const CLIENT_ERRORS_PATH = '/api/client-errors';

/**
 * POO-437: the timings mirror route in one place, mirroring
 * {@link CLIENT_ERRORS_PATH}: the admin client posts here and the diag-log
 * failure-observer exclusion matches against it — one literal, two
 * consumers, no drift.
 */
export const CLIENT_TIMINGS_PATH = '/api/client-timings';

/**
 * POO-343: one mirrored error event, exactly what polo-admin's public
 * `POST /api/client-errors` accepts per POL-358. The text fields are already
 * scrubbed by the sender (the same rules the Alibaba Cloud RUM report went
 * through); the server applies its own pass again. `path` is deliberately
 * never sent by the desktop (a path can carry a query string, and the events
 * are not about a route).
 */
export interface ClientErrorEventPayload {
  /** ISO-8601 UTC, when the error was captured. */
  occurredAt: string;
  /** Sentry level vocabulary; the desktop only mirrors error-level events. */
  level: 'fatal' | 'error' | 'warning' | 'info';
  /** What produced the event (POL-358 kind vocabulary). */
  kind: 'uncaught_exception' | 'unhandled_rejection' | 'render_error' | 'console_error' | 'business_failure';
  /** Exception class name, when the event has an exception. */
  name?: string;
  /** Scrubbed, length-capped message (the desktop caps at 300 characters). */
  message: string;
  /** Scrubbed, length-capped stack head (the desktop caps at 600 characters). */
  stack?: string;
  /** Server-side correlation id, when the event carries one. */
  requestId?: string;
  /** At most 20 tags of at most 200 characters each; `account_hash` included. */
  tags?: Record<string, string>;
}

/** The 202 answer's body: counts only — no stored data is echoed back. */
export interface ClientErrorsReceipt {
  accepted: number;
  rejected: number;
}

/**
 * POO-437: one per-turn timing record, exactly what the desktop sends to
 * polo-admin's `POST /api/client-timings` (see {@link CLIENT_TIMINGS_PATH}).
 * Numbers and enum values only — the shape is the diagnostics'
 * `TurnTimingRecord` (packages/shared/src/diagnostics), bound to it by the
 * type-level assertion at the bottom of this file (a TYPE-only import, erased
 * at runtime: the admin surface must stay importable from the renderer
 * bundle, and the diagnostics entry pulls `node:fs`). The client validates
 * against the diagnostics whitelist before queueing, so a record that reaches
 * this type is already bounded; the field bounds and the platform/enums
 * vocabulary live in the contract file
 * `packages/shared/src/admin/__fixtures__/client-timings-contract.v1.json`,
 * which the contract-consistency test pins against this validator.
 */
export interface ClientTimingRecord {
  v: 1;
  appVersion: string;
  /** `<os>-<arch>` (e.g. `darwin-arm64`) — the contract's `identifierPattern`. */
  platform: string;
  sessionKind: 'desktop' | 'sdk';
  billing: 'none' | 'legacy' | 'v2';
  newSession: boolean;
  modelFamily: 'deepseek' | 'glm' | 'unknown';
  // POO-479 unit 4: bound to the validator's closed enum (now 11 values —
  // the worker turn outcomes ride the same stopReason column) instead of a
  // hand-copied union, so the two can never drift again.
  stopReason: import('../diagnostics/diag-log.ts').TurnTimingStopReason;
  /** `null` = the phase was not reached before the turn ended. */
  sendToAgentReadyMs: number | null;
  /** `null` = the phase was not reached before the turn ended. */
  agentReadyToChatStartingMs: number | null;
  /** `null` = the phase was not reached before the turn ended. */
  chatStartingToFirstActivityMs: number | null;
  /** `null` = the phase was not reached before the turn ended. */
  chatStartingToFirstTextMs: number | null;
  totalMs: number;
  steps: number;
  retries: number;
  httpErrors: number;
}

/** The 202 answer's body of the timings endpoint: counts only. */
export interface ClientTimingsReceipt {
  accepted: number;
  rejected: number;
}

/**
 * POO-437 review: bind the wire type to the validated record type so the two
 * can never drift apart by hand again. TYPE-only import (erased at runtime —
 * the admin surface must stay importable from the renderer bundle, and the
 * diagnostics entry pulls `node:fs`). If `TurnTimingRecord` ever stops being
 * assignable to `ClientTimingRecord`, this declaration fails to compile.
 */
type _TurnTimingRecordSatisfiesClientTimingRecord =
  import('../diagnostics/diag-log.ts').TurnTimingRecord extends ClientTimingRecord ? true : never;
const _TURN_TIMING_RECORD_MATCHES_CLIENT_TIMING_RECORD: _TurnTimingRecordSatisfiesClientTimingRecord = true;

/** POO-326: which embedded console a handoff ticket/capability refers to. */
export type ConsoleHandoffTarget = 'enterprise' | 'creator';

/** POO-326 `GET /api/me/admin-entries` — the enterprise entry object. */
export interface AdminEntriesEnterprise {
  visible: boolean;
  entry: string;
  /** POL-354: per-space membership list when the server includes it. Not consumed by the desktop. */
  enterprises?: readonly unknown[];
  /** POL-354: true only when the account holds NO valid Owner/Manager role anywhere. */
  canCreate?: boolean;
}

/** POO-326 `GET /api/me/admin-entries` — the creator entry object. */
export interface AdminEntriesCreator {
  visible: boolean;
  qualification?: unknown;
  entry: string;
}

/**
 * POO-326: explicit "this backend supports embedded console handoff" marker
 * (contract C6), AFTER the consumer's capability judgment: `landing` is a
 * valid single-`/` path starting with `/console/handoff` and `targets` only
 * carries known values. The wire field arrives unvalidated (see
 * {@link AdminEntries}); missing or malformed both degrade to "not
 * supported", so this type is the renderer's parsed result, not the wire
 * shape.
 */
export interface AdminConsoleHandoffCapability {
  landing: string;
  targets: readonly ConsoleHandoffTarget[];
}

/** POO-326 `GET /api/me/admin-entries` normalized payload. */
export interface AdminEntries {
  enterprise: AdminEntriesEnterprise;
  creator: AdminEntriesCreator;
  /**
   * Raw `consoleHandoff` wire value, unvalidated: missing = backend not
   * upgraded; malformed = the consumer's capability judgment treats it as
   * missing (with a diagnostic log). Never fails the whole response.
   */
  consoleHandoff?: unknown;
}

export type AdminErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_DISABLED'
  | 'TOKEN_REVOKED'
  | 'TOKEN_EXPIRED'
  | 'INVALID_TOKEN'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'MEMBERSHIP_REMOVED'
  | 'MEMBERSHIP_SUSPENDED'
  | 'ORGANIZATION_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'SERVER_ERROR'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'UNKNOWN_ERROR'
  | 'idempotency_conflict'
  | 'join_link_not_allowed'
  | 'join_token_invalid'
  | 'join_token_cancelled'
  | 'join_token_expired'
  | 'join_token_exhausted'
  | 'phone_mismatch'
  | 'last_owner_required'
  | 'duplicate_request'
  | 'creator_skill_feature_disabled'
  | 'product_space_contract_unsupported'
  | 'billing_contract_unsupported'
  | 'creator_skill_upload_cancelled'
  | 'artifact_type_not_allowed'
  | 'artifact_not_found'
  | 'artifact_slug_conflict'
  | 'artifact_not_deletable'
  | 'version_not_deletable'
  | 'invalid_skill_archive'
  | 'skill_validation_failed'
  | 'archive_policy_exceeded'
  | 'version_conflict'
  | 'artifact_not_published'
  | 'artifact_version_revoked'
  | 'artifact_access_denied'
  | 'upload_expired'
  | 'checksum_mismatch'
  | 'content_digest_mismatch'
  | 'insufficient_credit'
  /** POO-239: post-paid in-flight ceiling — a DEFINITIVE rejection (HTTP 409)
   * of an admission/run start, like insufficient_credit; never a 429. */
  | 'in_flight_limit'
  | 'quota_exhausted'
  | 'budget_exhausted'
  | 'run_finalized'
  | PhoneAuthErrorCode
  // POO-196 project-context wire codes (`pc_*`), owned by the generated
  // contract; SAFE_ADMIN_ERROR_MESSAGES carries no entries for these — the
  // generic 'Admin request failed' fallback is intentional and callers
  // (server-core) branch on the code itself.
  | PcErrorCode
  // POO-196 追加轮 client-enterprise wire codes, owned by the generated
  // contract; SAFE_ADMIN_ERROR_MESSAGES carries no entries for these — the
  // generic fallback is intentional and server-core branches on the code.
  | ClientEnterpriseErrorCode
  | ProjectErrorCode
  | ProjectSkillsErrorCode
  | ProjectAutomationsErrorCode
  | ProjectPromptsErrorCode
  | LocalAdminErrorCode
  | SupportReportErrorCode
  // POO-326 console-handoff wire codes (POL-353); the safe-message map has no
  // entries for these — callers branch on the code itself.
  | ConsoleHandoffErrorCode
  // POO-338 desktop browser-login wire codes (POL-357); same discipline —
  // callers branch on the code itself.
  | DesktopLoginErrorCode
  // POO-343 client-error mirror wire codes (POL-360); same discipline — the
  // diagnostic log records the real code, callers branch on it.
  | ClientErrorsErrorCode;

export interface AdminErrorDetails {
  retryAfter?: number;
  /** POO-226: the quota a `rate_limited` answer hit, when the server names a known one. */
  window?: SupportReportRateLimitWindow;
  /** POO-223: server-side correlation id of a failed request (POL-292 header or polo-admin body). */
  requestId?: string;
  /**
   * POO-408 (POO-194 route A): the validated `start_rejected` receipt of a
   * combined-prepare refusal. Present only when the server's own structured
   * annex passes the contract shape — the client never trusts a loose body.
   */
  assistantPreparation?: AssistantPreparationRejection;
  /**
   * POO-408: the settled usage acknowledgement of a settlement whose closure
   * was deterministically refused after the fact (409 `run_finalized`). The
   * report itself succeeded and replays idempotently, so the caller must not
   * lose the fact it just banked.
   */
  assistantSettlement?: AssistantSettlementAcknowledgement;
  /**
   * POO-450 U3 (POL-403): the valid holder a `pc_edit_lease_held` 409 refused
   * with. Present only when the server's own structured annex passes the
   * contract shape (`PcEditLeaseDtoSchema`) — an off-shape body is dropped,
   * never trusted as evidence about who holds the file.
   */
  editLease?: PcEditLeaseDto;
}

export class AdminError extends Error {
  readonly errorCode: AdminErrorCode;
  readonly status?: number;
  readonly details?: AdminErrorDetails;
  /**
   * POO-314 review F7: set when `errorCode` was derived from the HTTP status
   * alone — the response body carried no recognizable machine code (an HTML
   * or WAF interstitial). The refresh boundary refuses to treat such an
   * answer as a definite verdict about the account; a body code stays
   * authoritative.
   */
  readonly codeFromStatus?: boolean;
  /**
   * POO-382: set on transport-level NETWORK_ERROR wrappers whose cause chain
   * proves the request never left the client (connection-refused / DNS /
   * connect-stage timeout / connect-stage certificate family). The opt-in
   * read-retry budget uses it to retry a non-GET safely; absent means "not
   * proven", and writes are never replayed on an unproven failure.
   */
  readonly definitelyNotSent?: boolean;

  constructor(message: string, errorCode: AdminErrorCode, options?: {
    status?: number;
    details?: AdminErrorDetails;
    cause?: unknown;
    codeFromStatus?: boolean;
    definitelyNotSent?: boolean;
  }) {
    super(message, { cause: options?.cause });
    this.name = 'AdminError';
    this.errorCode = errorCode;
    this.status = options?.status;
    this.details = options?.details;
    this.codeFromStatus = options?.codeFromStatus;
    this.definitelyNotSent = options?.definitelyNotSent;
  }
}

/** POL-102 minimal App billing contract. Payer/price are server-derived and never appear here. */
export type AdminStartAppRunInput = AppRuntimeStartInput;

export interface AdminStartAppRunResponse {
  run: { runId: string; status: 'running' };
}

export type AdminGetAppRequestResponse = z.infer<typeof billingRuntimeRequestResponseSchema>;
export type AdminAdmitAppRequestInput = BillingRuntimeAdmissionInput;
export type AdminAdmitAppRequestResponse = z.infer<typeof billingRuntimeAdmissionResponseSchema>;

export type AdminRecordAppUsageInput = BillingRuntimeUsageInput;

export interface AdminRecordAppUsageResponse {
  resolution?: 'platform_absorbed';
  runId: string;
  requestId: string;
  recorded: boolean;
  settlement?: 'pending' | 'confirmed' | 'no_charge';
}

export type AdminFinishAppRunInput = BillingRuntimeFinishInput;

export interface AdminFinishAppRunResponse {
  runId: string;
  status: AdminFinishAppRunInput['status'];
  settlement?: 'pending' | 'confirmed' | 'no_charge';
}

/** POO-408 (POO-194 route A): one combined assistant preparation — the flat
 * acknowledgement the client derives from the wire contract. */
export interface AdminAssistantPreparationResponse {
  request: { requestId: string; state: 'admitted'; providerCorrelation: { nonce: string; header: 'X-Polo-Request-Id' } };
  idempotent: boolean;
  runId: string;
}

/** POO-408: one single-round-trip assistant settlement. The terminal projection
 * `run` is present only when THIS round trip attempted the run's closure. */
export interface AdminSettleAssistantRunResponse {
  runId: string;
  requestId: string;
  recorded: boolean;
  settlement?: 'pending' | 'confirmed' | 'no_charge';
  resolution?: 'platform_absorbed';
  run?: { runId: string; status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown' | 'timed_out' };
}

/** POO-409 W7: the settled usage acknowledgement that rides
 * `details.assistantSettlement` when a settle's closure was refused after the
 * fact. It is the exact wire projection the settlement route answers with
 * (validated, never a loose body), so the client derives the flat
 * acknowledgement from it instead of trusting an unproven shape. */
export type AssistantSettlementAcknowledgement = z.infer<typeof billingAssistantSettlementResponseSchema>;
