import {browserPolicyResponseSchema,type BrowserPolicyResponse} from "./browser-policy-contract";
import { SkillTurnBeginSchema, SkillTurnOperationSchema, SkillTurnReceiptSchema, type SkillTurnBegin, type SkillTurnReceipt } from './skill-turn-contract.ts';
import {
  PROJECT_SKILL_HARD_MAX_ARCHIVE_BYTES,
  PROJECT_SKILL_MAX_EXPORT_ALL_UNCOMPRESSED_BYTES,
  PROJECT_SKILLS_ERROR_CODES,
  CreateProjectSkillInputSchema,
  DeleteProjectSkillResponseSchema,
  DecideProjectSkillProposalInputSchema,
  DecideProjectSkillProposalResponseSchema,
  ListProjectSkillProposalsResponseSchema,
  ListProjectSkillVersionsResponseSchema,
  ListProjectSkillsResponseSchema,
  ProjectSkillLimitsResponseSchema,
  ProjectSkillMutationResponseSchema,
  ProjectSkillProposalFilesResponseSchema,
  PublishProjectSkillVersionInputSchema,
  SetProjectSkillEnablementInputSchema,
  SetProjectSkillEnablementResponseSchema,
  SubmitProjectSkillProposalInputSchema,
  SubmitProjectSkillProposalResponseSchema,
  UpdateProjectSkillInputSchema,
  type CreateProjectSkillInput,
  type DecideProjectSkillProposalInput,
  type DecideProjectSkillProposalResponse,
  type DeleteProjectSkillResponse,
  type ListProjectSkillProposalsResponse,
  type ListProjectSkillVersionsResponse,
  type ListProjectSkillsResponse,
  type ProjectSkillLimitsResponse,
  type ProjectSkillMutationResponse,
  type ProjectSkillProposalFilesResponse,
  type PublishProjectSkillVersionInput,
  type SetProjectSkillEnablementInput,
  type SetProjectSkillEnablementResponse,
  type SubmitProjectSkillProposalInput,
  type SubmitProjectSkillProposalResponse,
  type UpdateProjectSkillInput,
} from './project-skills-contract.ts';
import {
  PROJECT_AUTOMATIONS_ERROR_CODES,
  AppendAutomationRunRecordInputSchema,
  AppendAutomationRunRecordResponseSchema,
  ClaimAutomationRunInputSchema,
  ClaimAutomationRunResponseSchema,
  CreateProjectAutomationInputSchema,
  DeleteProjectAutomationResponseSchema,
  GetProjectAutomationResponseSchema,
  ListAutomationRunRecordsResponseSchema,
  ListProjectAutomationsResponseSchema,
  ProjectAutomationMutationResponseSchema,
  UpdateProjectAutomationInputSchema,
  type AppendAutomationRunRecordInput,
  type AppendAutomationRunRecordResponse,
  type ClaimAutomationRunInput,
  type ClaimAutomationRunResponse,
  type CreateProjectAutomationInput,
  type DeleteProjectAutomationResponse,
  type GetProjectAutomationResponse,
  type ListAutomationRunRecordsQuery,
  type ListAutomationRunRecordsResponse,
  type ListProjectAutomationsResponse,
  type ProjectAutomationMutationResponse,
  type UpdateProjectAutomationInput,
} from './project-automations-contract.ts';
import {
  PROJECT_PROMPT_ERROR_CODES,
  CreateProjectPromptInputSchema,
  DecideProjectPromptProposalInputSchema,
  DeleteProjectPromptResponseSchema,
  DecideProjectPromptProposalResponseSchema,
  ListProjectPromptProposalsResponseSchema,
  ListProjectPromptsResponseSchema,
  ProjectPromptMutationResponseSchema,
  SubmitProjectPromptProposalInputSchema,
  SubmitProjectPromptProposalResponseSchema,
  UpdateProjectPromptInputSchema,
  type CreateProjectPromptInput,
  type DecideProjectPromptProposalInput,
  type DecideProjectPromptProposalResponse,
  type DeleteProjectPromptResponse,
  type ListProjectPromptProposalsResponse,
  type ListProjectPromptsResponse,
  type ProjectPromptMutationResponse,
  type SubmitProjectPromptProposalInput,
  type SubmitProjectPromptProposalResponse,
  type UpdateProjectPromptInput,
} from './project-prompts-contract.ts';
import {
  PC_ERROR_CODES,
  PcAssetListResponseSchema,
  PcAssetVersionsResponseSchema,
  PcCompleteUploadResponseSchema,
  PcCreateAssetInputSchema,
  PcCreateEntryInputSchema,
  PcCreateUploadInputSchema,
  PcDeleteEntryInputSchema,
  PcDigestResponseSchema,
  PcDownloadResponseSchema,
  PcEditLeaseDtoSchema,
  PcEditLeaseReleaseResponseSchema,
  PcEditLeaseResponseSchema,
  PcEntryMutationResponseSchema,
  PcEntryRevisionInputSchema,
  PcEntryVersionResponseSchema,
  PcEntryVersionsResponseSchema,
  PcFactsResponseSchema,
  PcMutationResponseSchema,
  PcPreviewResponseSchema,
  PcReadPageResponseSchema,
  PcReadResponseSchema,
  PcRebuildResponseSchema,
  PcRelatedEntriesRequestSchema,
  PcRelatedEntriesResponseSchema,
  PcRestoreEntryVersionInputSchema,
  PcRestoreInputSchema,
  PcScopedSearchResponseSchema,
  PcSearchResponseSchema,
  PcSetConfirmedInputSchema,
  PcSetPinnedInputSchema,
  PcSummaryResponseSchema,
  PcUpdateAssetInputSchema,
  PcUpdateEntryInputSchema,
  PcUploadGrantResponseSchema,
  type PcAssetListResponse,
  type PcAssetVersionsResponse,
  type PcCompleteUploadResponse,
  type PcCreateAssetInput,
  type PcCreateEntryInput,
  type PcCreateUploadInput,
  type PcDeleteEntryInput,
  type PcDigestResponse,
  type PcDownloadResponse,
  type PcEditLeaseDto,
  type PcEditLeaseReleaseResponse,
  type PcEditLeaseResponse,
  type PcEntryMutationResponse,
  type PcEntryRevisionInput,
  type PcEntryVersionResponse,
  type PcEntryVersionsResponse,
  type PcFactsResponse,
  type PcMutationResponse,
  type PcPreviewResponse,
  type PcReadPageResponse,
  type PcReadResponse,
  type PcRebuildResponse,
  type PcRelatedEntriesRequest,
  type PcRelatedEntriesResponse,
  type PcRestoreEntryVersionInput,
  type PcRestoreInput,
  type PcScopedSearchResponse,
  type PcSearchResponse,
  type PcSetConfirmedInput,
  type PcSetPinnedInput,
  type PcSummaryResponse,
  type PcUpdateAssetInput,
  type PcUpdateEntryInput,
  type PcUploadGrantResponse,
} from './project-context-contract.ts';
// POO-261 C2: the read/search response compat projections live at the
// protocol layer (never hand-edit the GENERATED contract). The admin client
// parses through the same unions the transport uses so a paged read
// (`offset` present) or a scoped search (`scope` present) keeps parsing while
// the legacy branch stays byte-identical.
import {
  PcReadResponseCompatSchema,
  PcSearchResponseCompatSchema,
} from '../protocol/project-context.ts';
import {
  PROJECT_CONTRACT_VERSION,
  PROJECT_CONTRACT_R3_QUERY_VALUE,
  PROJECT_CONTRACT_R4_QUERY_VALUE,
  PROJECT_CONTRACT_R5_QUERY_VALUE,
  ListProjectsResponseR4NegotiatedSchema,
  ListProjectsResponseR5NegotiatedSchema,
  ListPersonalProjectsResponseR4NegotiatedSchema,
  ProjectMutationResponseR4NegotiatedSchema,
  PersonalProjectMutationResponseR4NegotiatedSchema,
  PROJECT_ERROR_CODES,
  AddProjectMembersInputSchema,
  CreateMyAppInputSchema,
  CreateProjectInputSchema,
  DeleteMyAppResponseSchema,
  ListMyAppsResponseSchema,
  ListOrganizationColleaguesResponseR4Schema,
  ListOrganizationColleaguesResponseSchema,
  ListPersonalProjectsResponseSchema,
  ListProjectMembersResponseR4Schema,
  ListProjectMembersResponseSchema,
  ListProjectsResponseNegotiatedSchema,
  ListProjectsResponseSchema,
  PersonalProjectMutationResponseSchema,
  ProjectMutationResponseNegotiatedSchema,
  ProjectMutationResponseSchema,
  PublishMyAppResponseSchema,
  ProjectMigrationMappingResponseSchema,
  RemoveProjectMemberResponseSchema,
  UpdateProjectInputR3Schema,
  UpdateProjectInputSchema,
  UpdateProjectMemberInputSchema,
  UpdateProjectMemberResponseSchema,
  WithdrawMyAppResponseSchema,
  MyAppMutationResponseSchema,
  type MyAppCreateOutcome,
  type AddProjectMembersInput,
  type CreateMyAppInput,
  type CreateProjectInput,
  type DeleteMyAppResponse,
  type ListMyAppsResponse,
  type ListOrganizationColleaguesResponse,
  type ListOrganizationColleaguesResponseR4,
  type ListPersonalProjectsResponse,
  type ListProjectMembersResponse,
  type ListProjectMembersResponseR4,
  type ListProjectsResponse,
  type ListProjectsResponseNegotiated,
  type ListProjectsResponseR4Negotiated,
  type ListProjectsResponseR5Negotiated,
  type ListPersonalProjectsResponseR4Negotiated,
  type ProjectMutationResponseR4Negotiated,
  type PersonalProjectMutationResponseR4Negotiated,
  type PersonalProjectMutationResponse,
  type ProjectMigrationMappingResponse,
  type ProjectMutationResponse,
  type ProjectMutationResponseNegotiated,
  type PublishMyAppResponse,
  type RemoveProjectMemberResponse,
  type UpdateProjectInput,
  type UpdateProjectInputR3,
  type UpdateProjectMemberInput,
  type UpdateProjectMemberResponse,
  type WithdrawMyAppResponse,
  type MyAppMutationResponse,
} from './project-contract.ts';
import {
  CLIENT_ENTERPRISE_CONTRACT_VERSION,
  CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
  CLIENT_ENTERPRISE_ERROR_CODES,
  CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER,
  CLIENT_ENTERPRISE_PAGE_MAX_LIMIT,
  clientColleagueInvitationReceiptSchema,
  clientColleagueOptionsResponseR4Schema,
  clientColleagueOptionsResponseSchema,
  clientCollaborationRosterResponseR4Schema,
  clientCollaborationRosterResponseSchema,
  clientCreateColleagueInvitationCommandSchema,
  clientCreateEnterpriseCommandSchema,
  clientCreateEnterpriseResponseSchema,
  clientCreateInvitationCommandSchema,
  clientCreateInvitationResponseSchema,
  clientCreateReceiptSchema,
  clientInvitationListResponseSchema,
  clientMemberRosterResponseSchema,
  type ClientColleagueInvitationReceipt,
  type ClientColleagueOptionsResponse,
  type ClientColleagueOptionsResponseR4,
  type ClientCollaborationRosterResponse,
  type ClientCollaborationRosterResponseR4,
  type ClientCreateColleagueInvitationCommand,
  type ClientCreateColleagueInvitationResponse,
  type ClientCreateEnterpriseCommand,
  type ClientCreateEnterpriseResponse,
  type ClientCreateInvitationCommand,
  type ClientCreateInvitationResponse,
  type ClientCreateReceipt,
  type ClientInvitationListResponse,
  type ClientMemberRosterResponse,
} from './client-enterprise-contract.ts';
// The negotiated R3 list composition lives in the protocol layer (it joins
// the generated envelope with the v1 ProductSpace list schema, both protocol
// concerns) and is re-exported through @polo-ai/shared/protocol.
import {
  PmProductSpacesListR3ResponseSchema,
  type PmProductSpacesListR3Response,
} from '../protocol/project-members';
// POO-215 U6: capabilities read through the compat projection — the `parsing`
// block is absent on an older admin, and this is the one read path that must
// tolerate that (the GENERATED contract keeps the field required).
import {
  PcCapabilitiesCompatSchema,
  type PcCapabilitiesCompat,
} from '../protocol/project-context';
// POO-253 v2: the pskill LOCAL codes join AdminErrorCode by type (like the
// pc_* codes above) wherever this client's safe-message mapping must accept
// them — the canonical list lives in the protocol layer, never as bare
// literals here.
import { type ProjectSkillsLocalErrorCode } from '../protocol/project-skills';
import {
  AdminError,
  type AdminAuthConfig,
  type AdminErrorCode,
  type AdminLlmConnectionsResponse,
  type AdminLoginResponse,
  type AdminPhoneAuthResponse,
  type AdminPhoneAuthChallengeConfig,
  type AdminRefreshResponse,
  type SendPhoneAuthCodeInput,
  type SendPhoneAuthCodeResponse,
  type SetAdminPasswordInput,
  type SetAdminPasswordResponse,
  type AdminValidateResponse,
  type VerifyPhoneAuthCodeInput,
  type AcceptOrganizationJoinResponse,
  type AppCatalogFetchResult,
  type AppReleaseDownload,
  type CreateOrganizationInput,
  type CreateOrganizationInvitationInput,
  type CreateOrganizationInvitationResponse,
  type CreateOrganizationJoinLinkInput,
  type CreateOrganizationJoinLinkResponse,
  type CreateOrganizationResponse,
  type ListOrganizationsResponse,
  type OrganizationInvitation,
  type OrganizationJoinLink,
  type OrganizationJoinPreview,
  type OrganizationMember,
  type OrganizationMembership,
  type UpdateOrganizationMemberInput,
  type CreatorArtifact,
  type CreatorArtifactCapability,
  type CreatorArtifactCatalogPage,
  type CreatorArtifactDetail,
  type CreatorArtifactManagerVersion,
  type CreatorSkillDownloadGrant,
  type CreatorSkillSafetyStatus,
  type CreatorSkillUploadGrant,
  type CreateCreatorArtifactInput,
  type CreateCreatorArtifactVersionInput,
  type SkillArchivePolicy,
  type AdminPlatformApp,
  type AdminPlatformRelease,
  type AdminSignedUpload,
  type AdminPlatformReleaseInput,
  type AdminGetAppRequestResponse,
  type AdminAdmitAppRequestInput,
  type AdminAdmitAppRequestResponse,
  type AdminStartAppRunInput,
  type AdminStartAppRunResponse,
  type AdminRecordAppUsageInput,
  type AdminRecordAppUsageResponse,
  type AdminFinishAppRunInput,
  type AdminFinishAppRunResponse,
  type AssistantBillingCapabilities,
  type AssistantPreparationRejection,
  type AssistantSettlementAcknowledgement,
  type AdminAssistantPreparationResponse,
  type AdminSettleAssistantRunResponse,
  type AdminEntries,
  type ConsoleHandoffTarget,
  type AdminDesktopLoginInitInput,
  type AdminDesktopLoginInitResponse,
  type AdminDesktopLoginPollInput,
  type AdminDesktopLoginPollResponse,
  DESKTOP_LOGIN_ERROR_CODES,
} from './types.ts';
import type {
  BillingAssistantPreparationInput,
  BillingAssistantSettlementInput,
} from './billing-runtime-contract.ts';
import { z, type ZodType } from 'zod';
import {
  GenerativeUiCapabilitySchema,
  type GenerativeUiCapability,
} from '../config/generative-ui.ts';
import {
  NativeInstallationAdmissionRequestSchema, NativeInstallationAdmissionSchema,
  NativeInstallationReportSchema, NativeInstallationReceiptSchema,
  type NativeInstallationAdmissionRequest, type NativeInstallationAdmission,
  type NativeInstallationReport, type NativeInstallationReceipt,
} from './native-installations-contract.ts';
import {
  AdminLoginResponseSchema,
  AdminPhoneAuthResponseSchema,
  AdminRefreshResponseSchema,
  AdminValidateResponseSchema,
  PaymentHandoffTicketSchema,
  type PaymentHandoffTicket,
  AdminEntriesResponseSchema,
  ConsoleHandoffTicketSchema,
  type ConsoleHandoffTicket,
  AirdropSsoTicketSchema,
  type AirdropSsoTicket,
  SendPhoneAuthCodeResponseSchema,
  SetAdminPasswordResponseSchema,
  DesktopLoginInitResponseSchema,
  DesktopLoginPollResponseSchema,
  AcceptOrganizationJoinResponseSchema,
  CreateOrganizationInvitationResponseSchema,
  CreateOrganizationJoinLinkResponseSchema,
  CreateOrganizationResponseSchema,
  ListOrganizationInvitationsResponseSchema,
  ListOrganizationMembersResponseSchema,
  ListOrganizationsResponseSchema,
  OrganizationInvitationMutationResponseSchema,
  OrganizationJoinLinkMutationResponseSchema,
  OrganizationJoinPreviewSchema,
  OrganizationMemberMutationResponseSchema,
  CreatorArtifactCapabilitySchema,
  CreatorArtifactCatalogPageSchema,
  CreatorArtifactDetailSchema,
  CreatorArtifactMutationResponseSchema,
  CreatorArtifactVersionCreatedResponseSchema,
  CreatorArtifactVersionSchema,
  CreatorArtifactVersionMutationResponseSchema,
  CreatorSkillDownloadGrantSchema,
  CreatorSkillSafetyStatusSchema,
  CreatorSkillSafetyStatusBatchSchema,
  CreatorSkillUploadGrantSchema,
  SkillArchivePolicySchema,
  WebAppArtifactPolicySchema,
  AppCatalogResponseSchema,
  AppReleaseDownloadSchema,
  AdminPlatformAppSchema,
  AdminPlatformReleaseSchema,
  AdminPlatformReleaseCreatedResponseSchema,
  AdminGetAppRequestResponseSchema,
  AdminAdmitAppRequestResponseSchema,
  AdminStartAppRunResponseSchema,
  AdminRecordAppUsageResponseSchema,
  AdminFinishAppRunResponseSchema,
  AdminAssistantPreparationResponseSchema,
  AdminAssistantPreparationRejectionSchema,
  AdminAssistantSettlementResponseSchema,
} from './schemas.ts';
import {
  createResolveLaunchPath,
  createProductSpaceCatalogPath,
  createSkillEnablementPath,
  UpdateSkillEnablementResponseSchema,
  ListProductSpacesResponseSchema,
  parseResolveLaunchResponseForProductSpace,
  parseProductSpaceCatalogResponseForProductSpace,
  PRODUCT_SPACE_CONTRACT_VERSION,
  ProductSpaceResponsePathError,
  ProductSpaceResponseScopeError,
} from '../product-spaces/index.ts';
import type {
  ListProductSpacesResponse,
  ResolveLaunchRequest,
  ResolveLaunchResponse,
} from '../product-spaces/types.ts';
import type { ArtifactInstanceId, CatalogEntryId } from '../product-spaces/ids.ts';
import type {
  TrustedProductSpaceCatalog,
  TrustedProductSpaceSummary,
} from '../product-spaces/schemas.ts';
import {
  MEMBER_CIRCLE_LEAVE_COMMAND,
  MemberCircleInvalidResponseError,
  parseSupportConfiguration,
  hasSupportImageSignature,
  SUPPORT_CONFIGURATION_PATH,
  SUPPORT_IMAGE_PATH,
  SUPPORT_MAX_IMAGE_BYTES,
  type SupportConfigurationReceipt,
  parseMemberCirclesResponse,
  parseMemberCheckoutResultResponse,
  parseMemberLeaveResponse,
  parseMemberMembershipsResponse,
  parseMemberOriginalOrderResponse,
  parseMemberRenewalPreviewResponse,
  type MemberCircleCheckoutResult,
  type MemberCircleLeaveMembership,
  type MemberCircleListResponse,
  type MemberCircleRenewalPreviewPayload,
  type MemberMembershipListResponse,
  type OriginalCircleOrder,
} from './member-circles.ts';
import {
  bytesToBase64,
  hasAvatarImageSignature,
  isAvatarImagePath,
  parseAvatarMutationResponse,
  parseMeProfileResponse,
  parseMembershipNameMutationResponse,
  AVATAR_IMAGE_MAX_BYTES,
  type AvatarMutationResponse,
  type AvatarMimeType,
  type MeProfile,
} from './me-profile.ts';
import {
  AdminRefreshBillingRpcInputSchema,
  SelfBillingAvailabilityResponseSchema,
  type SelfBillingAvailabilityResponse,
  type AdminRefreshBillingRpcInput,
} from './schemas.ts';
import { toAdminPathTemplate } from '../diagnostics/sanitize.ts';
import {
  CLIENT_ERRORS_ERROR_CODES,
  CLIENT_ERRORS_PATH,
  LOCAL_ADMIN_ERROR_CODES,
  SUPPORT_REPORT_ERROR_CODES,
  SUPPORT_REPORT_RATE_LIMIT_WINDOWS,
  CONSOLE_HANDOFF_ERROR_CODES,
  type ClientErrorEventPayload,
  type ClientErrorsReceipt,
  type ClientTimingRecord,
  type ClientTimingsReceipt,
  type SupportReportRateLimitWindow,
  CLIENT_TIMINGS_PATH,
} from './types.ts';
import { SUPPORT_REPORT_RECEIPT_SCHEMA, type SupportReportPayload, type SupportReportReceipt } from '../support/report-contract.ts';
import { buildAdminDeviceIdentityHeaders } from '../device-identity.ts';

const ADMIN_ERROR_CODES = new Set<AdminErrorCode>([
  'INVALID_CREDENTIALS',
  'ACCOUNT_DISABLED',
  'TOKEN_REVOKED',
  'TOKEN_EXPIRED',
  'INVALID_TOKEN',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'MEMBERSHIP_REMOVED',
  'MEMBERSHIP_SUSPENDED',
  'ORGANIZATION_UNAVAILABLE',
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'SERVER_ERROR',
  'TIMEOUT',
  'NETWORK_ERROR',
  'UNKNOWN_ERROR',
  'phone_auth_disabled',
  'invalid_phone',
  'verification_code_invalid',
  'verification_code_expired',
  'verification_attempts_exceeded',
  'phone_not_registered',
  'sms_rate_limited',
  'sms_send_failed',
  'phone_auth_configuration_error',
  'invalid_credentials',
  'idempotency_conflict',
  'join_link_not_allowed',
  'join_token_invalid',
  'join_token_cancelled',
  'join_token_expired',
  'join_token_exhausted',
  'phone_mismatch',
  'last_owner_required',
  'duplicate_request',
  'creator_skill_feature_disabled',
  'creator_skill_upload_cancelled',
  'artifact_type_not_allowed',
  'artifact_not_found',
  'artifact_slug_conflict',
  'artifact_not_deletable',
  'version_not_deletable',
  'invalid_skill_archive',
  'skill_validation_failed',
  'archive_policy_exceeded',
  'version_conflict',
  'artifact_not_published',
  'artifact_version_revoked',
  'artifact_access_denied',
  'upload_expired',
  'checksum_mismatch',
  'content_digest_mismatch',
  'insufficient_credit',
  // POO-239: post-paid in-flight ceiling. Without this registration a 409
  // `{error:"in_flight_limit"}` would degrade to a status-derived code and the
  // coordinator could no longer tell a definitive rejection from an unknown
  // outcome.
  'in_flight_limit',
  'quota_exhausted',
  'budget_exhausted',
  'run_finalized',
  // POO-196: the generated project-context contract owns this list; the
  // spread keeps the passthrough set from drifting from it. readAdminErrorCode
  // only returns codes present here, so without it every pc_* failure would
  // degrade to a generic status-derived code.
  ...PC_ERROR_CODES,
  // POO-196 追加轮: the generated client-enterprise contract owns this list.
  // Note the ordering discipline — ADMIN_ERROR_CODE_ALIASES still wins for the
  // seven codes it already normalizes (unauthorized/forbidden/not_found/
  // validation_error/token_revoked/account_disabled/…), so those arrive on
  // AdminError as the legacy uppercase spelling; server-core's project-members
  // service maps them back onto the contract spelling. The remaining pm codes
  // (phone_verification_required, account_enterprise_exists, …) pass through
  // verbatim only because they are registered here.
  ...CLIENT_ENTERPRISE_ERROR_CODES,
  // POO-205: the client-held project contract owns this list; prj_*/myapps_*
  // codes are lexically distinct from the seven legacy aliases, so they pass
  // through verbatim and land on AdminError.errorCode unchanged.
  ...PROJECT_ERROR_CODES,
  // POO-253: the generated project-skills contract owns this list; pskill_*
  // codes pass through verbatim onto AdminError.errorCode.
  ...PROJECT_SKILLS_ERROR_CODES,
  // POO-496: the generated project-automations contract owns this list;
  // pauto_* codes pass through verbatim onto AdminError.errorCode (same
  // discipline as pskill_* above).
  ...PROJECT_AUTOMATIONS_ERROR_CODES,
  // POO-305: the generated project-prompts contract owns this list; pprompt_*
  // codes pass through verbatim onto AdminError.errorCode (same discipline as
  // pskill_* above).
  ...PROJECT_PROMPT_ERROR_CODES,
  // POO-223: local (non-server) failures carry stable codes too, so the UI
  // copy and the diagnostic log branch on the same identifier. They are never
  // read off a wire response in practice; registering them keeps
  // readAdminErrorCode from degrading a passthrough to a status code.
  ...Object.values(LOCAL_ADMIN_ERROR_CODES),
  // POO-226: wire codes of the public feedback endpoint, so a refused report
  // lands in the diagnostic log as `rate_limited` rather than `VALIDATION_ERROR`.
  ...Object.values(SUPPORT_REPORT_ERROR_CODES),
  // POO-326: console-handoff wire codes (POL-353). Without this registration
  // a 403 `phone_verification_required` / `creator_qualification_required` or
  // a 401 `source_session_invalid` would degrade to a status-derived code and
  // the renderer could no longer tell the three handoff outcomes apart.
  ...Object.values(CONSOLE_HANDOFF_ERROR_CODES),
  // POO-338: desktop browser-login wire codes (POL-357). Without this
  // registration a 403 `browser_login_disabled` or a 429 `rate_limited` would
  // degrade to a status-derived code and the login screen could not fall back
  // to its existing forms with the right copy.
  ...Object.values(DESKTOP_LOGIN_ERROR_CODES),
  // POO-343: client-error mirror wire codes (POL-360, `POST /api/client-errors`).
  // Without this registration a 429 `rate_limited` or a 503
  // `client_errors_unavailable` would degrade to a status-derived code and the
  // diagnostic log could not tell a throttled mirror from an unreachable one.
  ...Object.values(CLIENT_ERRORS_ERROR_CODES),
]);

const ADMIN_ERROR_CODE_ALIASES: Record<string, AdminErrorCode> = {
  account_disabled: 'ACCOUNT_DISABLED',
  forbidden: 'FORBIDDEN',
  invalid_token: 'INVALID_TOKEN',
  membership_removed: 'MEMBERSHIP_REMOVED',
  membership_suspended: 'MEMBERSHIP_SUSPENDED',
  not_found: 'NOT_FOUND',
  organization_unavailable: 'ORGANIZATION_UNAVAILABLE',
  token_expired: 'TOKEN_EXPIRED',
  token_revoked: 'TOKEN_REVOKED',
  unauthorized: 'UNAUTHORIZED',
  validation_error: 'VALIDATION_ERROR',
};

// Partial by design: domain unions that join AdminErrorCode (e.g. the
// POO-196 pc_* codes) intentionally have no entry here — getSafeAdminErrorMessage
// falls back to 'Admin request failed' and callers branch on the code itself.
const SAFE_ADMIN_ERROR_MESSAGES: Partial<Record<AdminErrorCode | ProjectSkillsLocalErrorCode, string>> = {
  product_space_contract_unsupported: 'ProductSpace contract is not supported by this client',
  billing_contract_unsupported: 'Billing contract is not supported by this client',
  INVALID_CREDENTIALS: 'Invalid username or password',
  ACCOUNT_DISABLED: 'Admin account is disabled',
  TOKEN_REVOKED: 'Admin session is no longer valid',
  TOKEN_EXPIRED: 'Admin session is no longer valid',
  INVALID_TOKEN: 'Admin session is no longer valid',
  UNAUTHORIZED: 'Admin session is no longer valid',
  FORBIDDEN: 'Admin request is not permitted',
  MEMBERSHIP_REMOVED: 'Organization membership is no longer available',
  MEMBERSHIP_SUSPENDED: 'Organization membership is suspended',
  ORGANIZATION_UNAVAILABLE: 'Organization is no longer available',
  NOT_FOUND: 'Admin resource was not found',
  VALIDATION_ERROR: 'Admin request was rejected',
  SERVER_ERROR: 'Admin service is temporarily unavailable',
  TIMEOUT: 'Admin request timed out',
  NETWORK_ERROR: 'Failed to reach admin server',
  UNKNOWN_ERROR: 'Admin request failed',
  phone_auth_disabled: 'Phone authentication is unavailable',
  invalid_phone: 'Phone number is invalid',
  verification_code_invalid: 'Verification code is invalid',
  verification_code_expired: 'Verification code has expired',
  verification_attempts_exceeded: 'Verification attempts exceeded',
  phone_not_registered: 'Phone number is not registered',
  sms_rate_limited: 'Phone authentication request was rate limited',
  sms_send_failed: 'Admin service is temporarily unavailable',
  phone_auth_configuration_error: 'Admin service is temporarily unavailable',
  invalid_credentials: 'Invalid username or password',
  idempotency_conflict: 'This organization request conflicts with an earlier submission',
  join_link_not_allowed: 'Public join links are only available for creator spaces',
  join_token_invalid: 'This invitation link is invalid',
  join_token_cancelled: 'This invitation link has been cancelled',
  join_token_expired: 'This invitation link has expired',
  join_token_exhausted: 'This invitation link has no uses remaining',
  phone_mismatch: 'This invitation is assigned to a different phone number',
  last_owner_required: 'The only active owner cannot be changed or removed',
  duplicate_request: 'This request is already being processed',
  creator_skill_feature_disabled: 'Creator Skill publishing and distribution are disabled',
  creator_skill_upload_cancelled: 'Creator Skill upload was cancelled',
  artifact_type_not_allowed: 'This artifact type is not allowed',
  artifact_not_found: 'Creator artifact was not found',
  artifact_slug_conflict: 'This Skill slug is already in use in the Creator Space',
  artifact_not_deletable: 'A published artifact can only be archived',
  version_not_deletable: 'Published and revoked versions cannot be deleted',
  invalid_skill_archive: 'The Skill ZIP is not valid',
  skill_validation_failed: 'SKILL.md validation failed',
  archive_policy_exceeded: 'The Skill ZIP exceeds the platform archive policy',
  version_conflict: 'The version must be higher than the latest published version',
  artifact_not_published: 'This Creator artifact is not published',
  artifact_version_revoked: 'This Creator Skill version has been revoked',
  artifact_access_denied: 'You do not have access to this Creator artifact',
  upload_expired: 'The upload address has expired',
  checksum_mismatch: 'The downloaded ZIP failed its checksum check',
  content_digest_mismatch: 'The extracted Skill content failed its integrity check',
  account_transition_pending: 'The previous account is still shutting down. Retry the sign-in.',
  insufficient_credit: 'Insufficient credit for this request',
  in_flight_limit: 'Too many unsettled in-flight requests for this account',
  quota_exhausted: 'Compute quota blocks this request',
  budget_exhausted: 'Budget limit blocks this request',
  run_finalized: 'This App run is already finalized',
  // POO-223: local failures (never sent by the server). The renderer never
  // shows these strings — useOnboarding maps the code to localized copy — but
  // server-core logs and RPC payloads carry them, so they stay descriptive and
  // free of paths or identifiers.
  LOCAL_CREDENTIAL_STORE_UNREADABLE: 'Local credential file cannot be read; sign-in was not saved',
  LOCAL_CREDENTIAL_WRITE_FAILED: 'Local credentials could not be written; sign-in was not saved',
  LOCAL_CREDENTIAL_DELETE_FAILED: 'Local credentials could not be cleared. Retry logout.',
  SESSION_CHANGED: 'The account session changed before the request completed. Sign in again.',
  // POO-253 v2: project-skill collaboration codes. getSafeAdminErrorMessage
  // replaces the server's raw message, so these fixed member-facing strings
  // keep the conflict reasons readable instead of "Admin request failed".
  pskill_revision_conflict: 'The project skill has a newer version; discard local changes and start from the latest version',
  pskill_note_required: 'Describe what you changed before submitting',
  pskill_not_direct_editor: 'Only the skill creator or a project admin can publish directly',
  pskill_proposal_forbidden: 'Skill creators and project admins publish directly instead of submitting a proposal',
  pskill_proposal_not_pending: 'This change has already been reviewed',
  pskill_local_state_unknown: 'The local copy state could not be verified; discard the local changes and try again',
};

const MAX_RETRY_AFTER_SECONDS = 86_400;
export const DEFAULT_ADMIN_REQUEST_TIMEOUT_MS = 15_000;

// POO-343: the 202 body of `POST /api/client-errors` (POL-358) — two counts,
// nothing echoed back. Tolerant on the surface, closed on the shape: extra
// fields pass, missing or non-numeric counts fail the parse.
const CLIENT_ERRORS_RECEIPT_SCHEMA = z.object({
  accepted: z.number(),
  rejected: z.number(),
}).passthrough();

// POO-437: the 202 body of `POST /api/client-timings` — the same two-count
// shape, so the reading discipline above carries over unchanged.
const CLIENT_TIMINGS_RECEIPT_SCHEMA = z.object({
  accepted: z.number(),
  rejected: z.number(),
}).passthrough();

/**
 * Login consumption boundary declared to Polo Admin via the `x-client`
 * header. POO-77 V1 acceptance (API-AUTH-01a / API-AUTH-01a-CLIENT-BOUNDARY):
 * the provider normalizes a MISSING x-client to `admin-console`
 * (polo-admin dev@83acdeca `src/app/api/auth/login/handler.ts`
 * normalizeLoginClient), and the admin-console boundary admits ONLY staff
 * platform_admins — a business member's password login therefore fails 403
 * before any token is signed.
 *
 * The Electron desktop is a business member consumption surface, so it
 * declares `polo-webui`: the existing business-only provider boundary that
 * returns body tokens for the desktop credential store. The management
 * organization-console password boundary remains cookie-only. Phone auth
 * retains its separate provider contract. The value must stay inside
 * the provider's six-value SessionClient set (`src/lib/auth.ts`); unknown
 * values are rejected with 400 before credential checks.
 */
export const ADMIN_LOGIN_CLIENT_HEADER_NAME = 'x-client' as const;
export const ADMIN_LOGIN_CLIENT = 'polo-webui' as const;

export function getSafeAdminErrorMessage(
  errorCode: AdminErrorCode | ProjectSkillsLocalErrorCode,
  status?: number,
): string {
  if (typeof status === 'number' && status >= 500) {
    return 'Admin service is temporarily unavailable';
  }
  return SAFE_ADMIN_ERROR_MESSAGES[errorCode] ?? 'Admin request failed';
}

export interface AdminClientTokenStore {
  getRefreshToken(): string | null | Promise<string | null>;
  /**
   * POO-382: the access token the store holds RIGHT NOW, when the store can
   * read it cheaply. The 401 branch consults it BEFORE reaching for the
   * refresh endpoint: a concurrent channel's single-flight refresh may have
   * already rotated the token while this request was in flight, and one retry
   * with the fresh token costs nothing. A raw 401 escalates to a refresh only
   * when the store still holds the very token this request used.
   */
  getAccessToken?(): Promise<string | null | undefined>;
  onTokensRefreshed?(tokens: AdminRefreshResponse): void | Promise<void>;
}

/**
 * POO-382: process-wide single-flight for admin token refreshes, keyed by
 * `${adminUrl}\n${refreshToken}`. Every AdminClient instance shares one map:
 * when opening a project fans out across the pc / pm / my-apps adapters and
 * several channels hit an expired access token together, the FIRST caller
 * puts the refresh token on the wire and every later caller with the same
 * token joins its promise. The server rotates refresh tokens, so a second
 * concurrent refresh with the same token is answered 401 token_revoked — the
 * single flight is what keeps one expired token from logging the whole
 * desktop out.
 *
 * POO-382 review F1: the flight INITIATOR owns the tokenStore write-back —
 * it starts in the same continuation that settles the wire, so a waiter
 * whose deadline expires can no longer lose the rotation (the server has
 * already consumed the old refresh token; the persistence now lands no
 * matter who is still awaiting). The map entry is removed only once BOTH
 * the wire and the write-back have settled: a late 401 arriving in that
 * window joins the flight and adopts the fresh token instead of replaying
 * the already-consumed refresh token. A FAILED refresh is never cached —
 * the wire rejects, nothing is written back, and the next caller starts a
 * fresh attempt.
 */
interface SharedAdminRefreshFlight {
  /** The server's answer, resolved the moment it parsed. Never waits for
   * the write-back, so joiners keep the exact wire semantics. */
  wire: Promise<AdminRefreshResponse>;
  /** Always fulfills; settles once the initiator's write-back landed or was
   * observed failing. Purely the key-removal gate. */
  persistence: Promise<void>;
}
const adminRefreshInFlight = new Map<string, SharedAdminRefreshFlight>();

/** POO-382: clear the single-flight registry between tests. */
export function resetAdminRefreshSingleFlightForTests(): void {
  adminRefreshInFlight.clear();
}

/**
 * POO-223: metadata about one failed admin request, observed at the single
 * `request()` choke point. Carries the route template (never the raw path),
 * status/error code, the server's request id when it answered, and duration.
 * No bodies, headers or tokens — the consumer writes it to the diagnostic log
 * and the recent-failure ring.
 */
export interface AdminRequestFailureObservation {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  errorCode: AdminErrorCode;
  status?: number;
  requestId?: string;
  /** POO-224: the client minted `x-polo-trace-id` of this logical request. The
   * server echoes it as its request id, so the two usually match; they differ
   * when the request never reached the proxy or the server minted its own. */
  traceId?: string;
  durationMs: number;
}

export type AdminRequestObserver = (observation: AdminRequestFailureObservation) => void;

// Module-level on purpose: the diagnostic log installs one observer for the
// main process, and this module must stay free of node imports so the
// renderer bundle can keep importing AdminError/getSafeAdminErrorMessage.
let adminRequestObserver: AdminRequestObserver | null = null;

export function setAdminRequestObserver(observer: AdminRequestObserver | null): void {
  adminRequestObserver = observer;
}

/**
 * POO-401: shape-rejection signature of an init call that carried the optional
 * `lang` field against a backend predating it. Only a definite 4xx answer
 * (rate-limit answers and the explicit disable flag excluded — those are
 * deployment states, not body rejections) justifies the one empty-body retry;
 * transport failures, timeouts and 5xx never do.
 */
function shouldFallbackDesktopLoginInit(error: unknown): boolean {
  if (!(error instanceof AdminError)) return false;
  const status = error.status;
  if (typeof status !== 'number' || status < 400 || status >= 500) return false;
  if (status === 429) return false;
  const errorCode: string = error.errorCode;
  return errorCode !== 'rate_limited' && errorCode !== 'RATE_LIMITED'
    && errorCode !== 'browser_login_disabled';
}

/**
 * POO-224 K5 (OBS-SRV-01): the identity the desktop declares on every admin
 * request so polo-admin stops recording every client as `node`.
 *
 * `x-polo-client: desktop/<version>/<os>/<arch>` is the server contract
 * (polo-admin `src/lib/request-id.ts` clientIdentityPattern); `User-Agent`
 * carries the same three values for the proxy access log, which only sees
 * headers. The Electron main process injects it once at startup; runtimes
 * that never inject one (tests, CLI, WebUI server) send neither header — the
 * version is never guessed.
 */
export const ADMIN_CLIENT_IDENTITY_HEADER_NAME = 'x-polo-client' as const;
export const ADMIN_CLIENT_USER_AGENT_PRODUCT = 'Polo-AI-Desktop' as const;
export const ADMIN_TRACE_ID_HEADER_NAME = 'x-polo-trace-id' as const;

export interface AdminClientIdentity {
  /** `app.getVersion()` in Electron. */
  version: string;
  /** Node `process.platform` vocabulary: darwin, win32, linux … */
  os: string;
  /** Node `process.arch` vocabulary: arm64, x64 … */
  arch: string;
}

// Mirrors the server's clientIdentityPattern segments so a value the server
// would silently discard is never put on the wire in the first place.
const CLIENT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
const CLIENT_OS_ARCH_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// Module-level for the same reason as the observer: one identity per process,
// injected by the main process without a reverse dependency from shared.
let adminClientIdentity: AdminClientIdentity | null = null;

/** Which segment of an injected identity the server's `clientIdentityPattern`
 * refuses: a category, never the value. Enough to tell a bad version string
 * apart from a bad platform/arch segment without logging either. */
export type AdminClientIdentityRejection = 'version' | 'platform_or_arch';

/**
 * Inject (or clear with `null`) the process-wide client identity. A malformed
 * value is rejected rather than truncated so the header never lies. Returns
 * whether the call succeeded: a valid value and `null` (clear) both return
 * `true`; a malformed value leaves nothing in effect and returns `false`, so
 * the caller can record that every request of this run loses the headers.
 */
export function setAdminClientIdentity(identity: AdminClientIdentity | null): boolean {
  if (identity === null) {
    adminClientIdentity = null;
    return true;
  }
  if (classifyAdminClientIdentity(identity) !== null) {
    adminClientIdentity = null;
    return false;
  }
  adminClientIdentity = { version: identity.version, os: identity.os, arch: identity.arch };
  return true;
}

/**
 * POO-437: the injected process identity, `null` until
 * `setAdminClientIdentity` ran (the desktop main process injects it at
 * startup). Consumers that stamp records with the app version and platform —
 * the per-turn timing records — read this instead of re-deriving the
 * version; a `null` here is the signal that this runtime records nothing.
 */
export function getAdminClientIdentity(): AdminClientIdentity | null {
  return adminClientIdentity;
}

/** `null` when the identity is acceptable, otherwise the segment class the
 * server would refuse: the version segment first, then platform/arch. */
export function classifyAdminClientIdentity(identity: AdminClientIdentity): AdminClientIdentityRejection | null {
  if (!CLIENT_VERSION_PATTERN.test(identity.version)) return 'version';
  if (!CLIENT_OS_ARCH_PATTERN.test(identity.os) || !CLIENT_OS_ARCH_PATTERN.test(identity.arch)) return 'platform_or_arch';
  return null;
}

export function buildAdminClientIdentityHeaders(identity: AdminClientIdentity): Record<string, string> {
  return {
    [ADMIN_CLIENT_IDENTITY_HEADER_NAME]: `desktop/${identity.version}/${identity.os}/${identity.arch}`,
    'User-Agent': `${ADMIN_CLIENT_USER_AGENT_PRODUCT}/${identity.version} (${identity.os}; ${identity.arch})`,
  };
}

/**
 * `req_` + lowercase UUID v4: the exact shape the server mints
 * (polo-admin `newRequestId`), inside its `[A-Za-z0-9._-]{1,128}` header
 * charset, and the one shape `sanitize.ts` exempts from the opaque-run
 * redaction so the id survives into the diagnostic log and feedback package.
 */
export const ADMIN_TRACE_ID_PATTERN = /^req_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function newAdminTraceId(): string {
  return `req_${crypto.randomUUID()}`;
}

const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * POO-314 review F7: the 401→embedded-refresh path needs the same temporary
 * classification the server handler applies to refresh failures. A rate
 * limit, a 5xx, a timeout or a network error is "come back later" — it must
 * surface as-is instead of being masked by the original 401.
 */
function isTemporaryAdminWireFailure(error: unknown): boolean {
  if (!(error instanceof AdminError)) return false;
  // Same spelling set as the server handler's isTemporaryAdminFailure; the
  // code union does not carry every registered alias, so widen to string.
  const errorCode: string = error.errorCode;
  return (
    errorCode === 'TIMEOUT'
    || errorCode === 'NETWORK_ERROR'
    || errorCode === 'SERVER_ERROR'
    || errorCode === 'RATE_LIMITED'
    || errorCode === 'rate_limited'
    || (typeof error.status === 'number' && (error.status >= 500 || error.status === 429))
  );
}

/**
 * POO-382: transport codes that PROVE the request was never sent — the
 * connection itself could not be established, so a retry cannot duplicate a
 * server-side effect. The first `code`-bearing object on the cause chain
 * decides (fetch implementations wrap as `TypeError: fetch failed` with the
 * real code on `cause`). ECONNRESET / UND_ERR_SOCKET / EPIPE are deliberately
 * ABSENT: the request may have reached the server before the socket died, and
 * replaying a write would double-apply it. So are the TLS/protocol family
 * (EPROTO, ERR_TLS_* — review F3): those failures also occur on an
 * ESTABLISHED socket's read/write path, where the request may already be on
 * the wire; connect-stage certificate codes stay (see below).
 */
const DEFINITELY_NOT_SENT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'NET_UNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  // Certificate-validation codes stay: they fire during CONNECT-stage trust
  // checks, before any request bytes are written — unlike EPROTO/ERR_TLS_*
  // (removed per review F3), which also occur on an established socket.
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function isDefinitelyNotSentCause(error: unknown): boolean {
  let current: unknown = error;
  // The chain is caller-constructed; bound the walk defensively.
  for (let depth = 0; current instanceof Error && depth < 10; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      // `ETIMEDOUT` alone is ambiguous — a connect-stage timeout proves the
      // request never left, a mid-request one does not; undici spells the
      // connect stage "connect ETIMEDOUT …".
      if (code === 'ETIMEDOUT') return current.message.startsWith('connect ETIMEDOUT');
      return DEFINITELY_NOT_SENT_ERROR_CODES.has(code);
    }
    current = current.cause;
  }
  return false;
}

/**
 * POO-382: whether a failed attempt inside the opt-in retry budget may be
 * followed by another attempt. GET reads retry on the transient transport
 * classes AND any 5xx by status (review F4: a 503 whose body carries a
 * machine code lands on that code, not the status-derived SERVER_ERROR
 * fallback, and must still retry); writes (every non-GET) retry ONLY on
 * `definitelyNotSent` proof that the request never left the client. Never
 * retried: an already-aborted caller signal, a streaming `readResponse`
 * body, the refresh endpoint itself, any 4xx except 429, and — POO-496 B2 —
 * an instance-configured DETERMINISTIC errorCode (`noRetryErrorCodes`): a
 * deployment-wide configuration state the admin answers with a dedicated
 * machine code is a verdict, not an outage, so the first attempt surfaces
 * it instead of burning the budget.
 */
function isRetryableAdminAttempt(
  error: unknown,
  options: AdminRequestOptions,
  path: string,
  noRetryErrorCodes?: ReadonlySet<string>,
): boolean {
  if (options.signal?.aborted) return false;
  if (options.readResponse) return false;
  if (path === '/api/auth/refresh') return false;
  if (!(error instanceof AdminError)) return false;
  // POO-496 B2: the deterministic-code exclusion wins over every rule below —
  // a body-coded `pc_feature_disabled` 5xx would otherwise ride the status
  // rule into the full budget.
  if (noRetryErrorCodes && noRetryErrorCodes.has(error.errorCode)) return false;
  if (options.method !== 'GET' && error.definitelyNotSent !== true) return false;
  if (options.method === 'GET') {
    // Review F4: 5xx is retryable by STATUS — `SERVER_ERROR` is only the
    // fallback for a body-less 5xx, while a body-coded one (503
    // pc_library_not_ready) carries its own errorCode.
    return (
      error.errorCode === 'TIMEOUT'
      || error.errorCode === 'NETWORK_ERROR'
      || error.status === 429
      || (typeof error.status === 'number' && error.status >= 500)
    );
  }
  return (
    error.errorCode === 'TIMEOUT'
    || error.errorCode === 'NETWORK_ERROR'
    || error.errorCode === 'SERVER_ERROR'
    || error.status === 429
  );
}

/**
 * POL-379 (poo205-contract-r3): the negotiation suffix for the enterprise
 * project routes. `'r3'` appends `?clientProjectContract=poo205-contract-r3`
 * (the exact literal the admin's projectContractNegotiationOf matches);
 * `'r1'`/undefined append nothing — an old backend and an un-negotiated
 * request get the identical frozen r1 wire.
 */
function contractQuerySuffix(contract?: 'r1' | 'r3' | 'r4' | 'r5'): string {
  if (contract === 'r3') return `?clientProjectContract=${PROJECT_CONTRACT_R3_QUERY_VALUE}`;
  // POO-537 (POL-397 archive slice): the SAME negotiation parameter carries
  // the r4 literal — an r4-aware backend upgrades the rows with `archivedAt`
  // and stamps the r4 contractVersion; an old backend ignores the parameter
  // and answers the frozen r1/r3 wire, which the r4-negotiated union falls
  // back to (the renderer reads 「无键即未归档」).
  if (contract === 'r4') return `?clientProjectContract=${PROJECT_CONTRACT_R4_QUERY_VALUE}`;
  // POO-624 (POL-422 members-summary slice): the SAME negotiation parameter
  // carries the r5 literal — an r5-aware backend upgrades the rows with the
  // per-project `members` preview and stamps the r5 contractVersion. The r5
  // literal is unknown to any OLDER backend — including an r4-aware one —
  // which answers the FROZEN r1 wire for it (缺 fileEditPolicy/archivedAt/
  // members); that body falls through the r5-negotiated union's r1 branch,
  // and the trusted pm service re-reads with 'r4' (补读兜底).
  if (contract === 'r5') return `?clientProjectContract=${PROJECT_CONTRACT_R5_QUERY_VALUE}`;
  return '';
}

/**
 * POO-408 (POO-194 route A): validate the deterministic start refusal the
 * admin echoes about THIS prepare attempt. Anything off-contract is dropped —
 * the caller must never learn a foreign identity from an error body.
 */
function readAssistantPreparationRejection(value: unknown): AssistantPreparationRejection | undefined {
  const result = AdminAssistantPreparationRejectionSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

/**
 * POO-409 W7 (POO-194 route A): validate the settled usage acknowledgement a
 * settlement answers with when the run's closure was refused after the fact.
 * Anything off-contract is dropped — an unprovable annex must never retire a
 * receipt, and the caller keeps failing instead of banking a guess.
 */
function readAssistantSettlementAcknowledgement(value: unknown): z.infer<typeof AdminAssistantSettlementResponseSchema> | undefined {
  const result = AdminAssistantSettlementResponseSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

/**
 * POO-450 U3 (POL-403): validate the current valid holder a
 * `pc_edit_lease_held` 409 names. Anything off-contract is dropped — the
 * caller must never learn a foreign identity from an error body.
 */
function readEditLeaseHolder(value: unknown): PcEditLeaseDto | undefined {
  const result = PcEditLeaseDtoSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

interface AdminRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  accessToken?: string;
  body?: unknown;
  /** POO-487: raw octet body (avatar upload). When set it wins over `body` —
   * sent verbatim with `contentType`, never JSON-encoded. */
  rawBody?: Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
  /** POO-224: minted once by the `request()` wrapper and threaded down so the
   * 401→refresh→retry recursion reuses it (one logical request, one trace). */
  traceId?: string;
  retryingAfterRefresh?: boolean;
  allowNotModified?: boolean;
  signal?: AbortSignal;
  deadlineAt?: number;
  redirect?: 'manual';
  readResponse?: (response: Response, signal: AbortSignal) => Promise<unknown>;
  /** POO-205 A3b: observe the raw Response (status) WITHOUT switching to
   * the streaming `readResponse` path — that path clears `data` on >=400,
   * which would erase the nested myapps_* error codes the caller branches
   * on. Purely observational; it never changes parsing or error handling. */
  onResponse?: (response: Response) => void;
  onAccessTokenRefreshed?: (token: string) => void;
}

export class AdminClient {
  private readonly adminUrl: string;
  private readonly tokenStore?: AdminClientTokenStore;
  private readonly requestTimeoutMs: number;
  /** POO-382: total wall-clock budget the read-retry wrapper may spend across
   * attempts. `undefined` (the default) keeps the single-attempt behavior —
   * every instance that does not opt in is wire-identical to before. */
  private readonly retryBudgetMs?: number;
  /** POO-496 B2: errorCodes that NEVER retry — deterministic configuration
   * states (e.g. the project-context `pc_feature_disabled`) the admin answers
   * with a dedicated machine code on every route of a deployment. `undefined`
   * keeps the pre-existing retry semantics untouched. */
  private readonly noRetryErrorCodes?: ReadonlySet<string>;

  constructor(adminUrl: string, options?: {
    tokenStore?: AdminClientTokenStore;
    requestTimeoutMs?: number;
    retryBudgetMs?: number;
    noRetryErrorCodes?: readonly string[];
  }) {
    const normalized = adminUrl.trim().replace(/\/+$/, '');
    if (!normalized) {
      throw new AdminError('Admin URL is required', 'VALIDATION_ERROR');
    }
    const requestTimeoutMs = options?.requestTimeoutMs
      ?? DEFAULT_ADMIN_REQUEST_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(requestTimeoutMs)
      || requestTimeoutMs <= 0
    ) {
      throw new AdminError(
        'Admin request timeout is invalid',
        'VALIDATION_ERROR',
      );
    }
    const retryBudgetMs = options?.retryBudgetMs;
    if (
      retryBudgetMs !== undefined
      && (!Number.isSafeInteger(retryBudgetMs) || retryBudgetMs <= 0)
    ) {
      throw new AdminError(
        'Admin retry budget is invalid',
        'VALIDATION_ERROR',
      );
    }
    const noRetryErrorCodes = options?.noRetryErrorCodes;
    if (
      noRetryErrorCodes !== undefined
      && (!Array.isArray(noRetryErrorCodes)
        || noRetryErrorCodes.some(code => typeof code !== 'string' || code.length === 0))
    ) {
      throw new AdminError(
        'Admin no-retry error codes are invalid',
        'VALIDATION_ERROR',
      );
    }
    this.adminUrl = normalized;
    this.tokenStore = options?.tokenStore;
    this.requestTimeoutMs = requestTimeoutMs;
    this.retryBudgetMs = retryBudgetMs;
    this.noRetryErrorCodes = noRetryErrorCodes && noRetryErrorCodes.length > 0
      ? new Set(noRetryErrorCodes)
      : undefined;
  }

  async login(identifier: string, password: string): Promise<AdminLoginResponse> {
    const response = await this.request<unknown>('/api/auth/login', {
      method: 'POST',
      headers: {
        [ADMIN_LOGIN_CLIENT_HEADER_NAME]: ADMIN_LOGIN_CLIENT,
        // POO-314: auth-boundary requests declare the stable random device
        // identity so the server can attribute (and later bind) sessions to
        // one installation. Regular business requests stay unchanged.
        ...buildAdminDeviceIdentityHeaders(),
      },
      body: { identifier, password },
    });
    return this.readSuccessResponse(response, AdminLoginResponseSchema);
  }

  async getAuthConfig(): Promise<AdminAuthConfig> {
    const response = await this.request<AdminAuthConfig>('/api/auth/config', {
      method: 'GET',
    });
    return {
      phoneAuthEnabled: response.phoneAuthEnabled === true,
      // POO-338: strict-by-default — a backend that predates the flag reads as
      // "off". Since POO-401 the login screen has no password form to fall
      // back on: the browser start button renders disabled with the
      // "unavailable" copy instead.
      browserLoginEnabled: (response as { browserLoginEnabled?: unknown }).browserLoginEnabled === true,
    };
  }

  /**
   * POO-409 W1 (POO-194 route A): read the assistant billing capability
   * versions off the same PUBLIC config endpoint. Interface discovery only —
   * it is never an authorization grant, so it carries no access token and can
   * never trip the 401 refresh boundary. A version OTHER than the exact
   * supported contract version (POO-409 review N1: a future `2` included)
   * means this client cannot speak that deployment's contract: it keeps the
   * legacy behaviour instead of guessing an upgrade or downgrade.
   */
  async getAssistantBillingCapabilities(): Promise<AssistantBillingCapabilities> {
    const response = await this.request<AdminAuthConfig>('/api/auth/config', {
      method: 'GET',
    });
    const record = response as unknown as Record<string, unknown>;
    const version = (key: string): boolean => {
      const value = record[key];
      return value === 1;
    };
    return {
      preparation: version('assistantPreparationVersion'),
      recovery: version('assistantRecoveryVersion'),
      settlement: version('assistantSettlementVersion'),
    };
  }

  /**
   * POO-338: mint one browser-login flow. NO session participates — this is
   * the one boundary where an unauthenticated client may call in. Device
   * identity rides the reviewed POL-333 headers (same as the password login)
   * so the minted session can be attributed to one installation; the raw
   * flowId/pollToken exist ONLY in this return value.
   *
   * POO-401: when a UI language is given it rides the body so the browser
   * page matches the app. A backend that predates the field rejects the body
   * with a 4xx — retry once with the historical empty body so the login still
   * works against an un-upgraded server. Rate limiting and the explicit
   * disable flag are answers about the deployment, not shape rejections; they
   * surface unchanged.
   */
  async initDesktopLogin(input?: AdminDesktopLoginInitInput): Promise<AdminDesktopLoginInitResponse> {
    const body: AdminDesktopLoginInitInput = input?.lang ? { lang: input.lang } : {};
    try {
      return await this.initDesktopLoginOnce(body);
    } catch (error) {
      if (!shouldFallbackDesktopLoginInit(error)) throw error;
      return await this.initDesktopLoginOnce({});
    }
  }

  private async initDesktopLoginOnce(
    body: AdminDesktopLoginInitInput,
  ): Promise<AdminDesktopLoginInitResponse> {
    const response = await this.request<unknown>('/api/auth/desktop-login/init', {
      method: 'POST',
      headers: buildAdminDeviceIdentityHeaders(),
      body,
    });
    return this.readSuccessResponse(response, DesktopLoginInitResponseSchema);
  }

  /**
   * POO-338: present BOTH secrets and learn the flow's fate. Always a 200 with
   * the closed `status` vocabulary — every non-ready answer keeps polling
   * decisions entirely in the caller. The `ready` body is the exact login
   * payload of the password login.
   */
  async pollDesktopLogin(input: AdminDesktopLoginPollInput): Promise<AdminDesktopLoginPollResponse> {
    const response = await this.request<unknown>('/api/auth/desktop-login/poll', {
      method: 'POST',
      body: {
        flowId: input.flowId,
        pollToken: input.pollToken,
      },
    });
    return this.readSuccessResponse(response, DesktopLoginPollResponseSchema);
  }

  async getPhoneAuthChallengeConfig(): Promise<AdminPhoneAuthChallengeConfig> {
    const response = await this.request<unknown>('/api/auth/phone/challenge/config', {
      method: 'GET',
    });
    const issuerUrl = response && typeof response === 'object'
      ? (response as Record<string, unknown>).issuerUrl
      : undefined;
    if (
      !response
      || typeof response !== 'object'
      || (response as Record<string, unknown>).type !== 'browser_redirect'
      || typeof issuerUrl !== 'string'
      || !issuerUrl
    ) {
      throw new AdminError(
        'Phone auth challenge configuration is invalid',
        'phone_auth_configuration_error',
      );
    }
    return {
      type: 'browser_redirect',
      issuerUrl,
    };
  }

  async sendPhoneAuthCode(input: SendPhoneAuthCodeInput): Promise<SendPhoneAuthCodeResponse> {
    const response = await this.request<unknown>('/api/auth/phone/send-code', {
      method: 'POST',
      body: {
        phone: input.phone,
        challengeToken: input.challengeToken,
      },
    });
    return this.readSuccessResponse(response, SendPhoneAuthCodeResponseSchema);
  }

  async verifyPhoneAuthCode(input: VerifyPhoneAuthCodeInput): Promise<AdminPhoneAuthResponse> {
    const response = await this.request<unknown>('/api/auth/phone/verify', {
      method: 'POST',
      // POO-314: same device identity declaration as the password login.
      headers: buildAdminDeviceIdentityHeaders(),
      body: {
        phone: input.phone,
        code: input.code,
      },
    });
    return this.readSuccessResponse(response, AdminPhoneAuthResponseSchema);
  }

  async setPassword(accessToken: string, input: SetAdminPasswordInput): Promise<SetAdminPasswordResponse> {
    const response = await this.request<unknown>('/api/auth/password', {
      method: 'POST',
      accessToken,
      body: { password: input.password },
    });
    return this.readSuccessResponse(response, SetAdminPasswordResponseSchema);
  }

  async refresh(refreshToken: string, requestContext?: {
    deadlineAt: number; signal?: AbortSignal; redirect: 'manual';
  }): Promise<AdminRefreshResponse> {
    // POO-382: every refresh in the process shares one promise per
    // (adminUrl, refreshToken). Concurrent 401s from different channels fan in
    // here; only the first caller puts the refresh token on the wire, so the
    // server-side rotation is never raced against itself (a replayed refresh
    // is answered 401 token_revoked and every joined channel loses its
    // session). The `requestContext` argument is kept for signature
    // compatibility but is deliberately NOT inherited: a shared refresh runs
    // on the canonical context below, so one caller's abort or deadline can
    // never kill the refresh the other joiners are waiting on.
    const key = `${this.adminUrl}\n${refreshToken}`;
    const inFlight = adminRefreshInFlight.get(key);
    if (inFlight) return inFlight.wire;
    const shared = this.beginSharedRefresh(refreshToken);
    adminRefreshInFlight.set(key, shared);
    // Removed once the wire AND the initiator's write-back have settled —
    // a failed refresh is never cached (the wire rejects, the persistence
    // gate settles immediately, nothing was written back). The cleanup
    // chain mirrors the wire rejection with `catch(() => {})`: the
    // rejection itself belongs to the JOINERS, and leaving it unobserved
    // here would surface as an unhandled one.
    const removeFlight = () => {
      if (adminRefreshInFlight.get(key) === shared) adminRefreshInFlight.delete(key);
    };
    void shared.wire.catch(() => {}).then(() => shared.persistence).then(removeFlight);
    return shared.wire;
  }

  /**
   * POO-382 review F1: assembles the shared flight — the wire promise every
   * joiner awaits, plus the initiator-owned tokenStore write-back. The
   * write-back starts in the same continuation that settles the wire, so it
   * runs even when every waiter has given up (deadline expired). A write-back
   * failure is OBSERVED but never changes the wire result: requesters keep
   * their original semantics (own 401 / shared temporary error) while the
   * persistence loss is logged and the map key outlives the wire until the
   * write-back settles.
   */
  private beginSharedRefresh(refreshToken: string): SharedAdminRefreshFlight {
    let settlePersistence: () => void = () => {};
    const persistence = new Promise<void>(resolve => { settlePersistence = resolve; });
    const wire = this.requestSharedRefresh(refreshToken);
    void wire
      .then(async refreshed => {
        try {
          const writeBack = this.tokenStore?.onTokensRefreshed?.(refreshed);
          if (writeBack) await Promise.resolve(writeBack);
          settlePersistence();
        } catch (error) {
          // Lowest-key observation (one line): the wire answer is untouched,
          // but the rotated tokens did not land — the next 401 will find the
          // stale stored token and must be diagnosable.
          console.error('[admin-client] token refresh write-back failed; rotated tokens were not persisted', error);
          settlePersistence();
        }
      })
      .catch(() => settlePersistence());
    return { wire, persistence };
  }

  /**
   * POO-382: the one wire call a single-flight refresh makes. Canonical
   * deadline `now + requestTimeoutMs`, never the initiator's signal or
   * deadline; still routed through `this.request()` so the trace-id
   * discipline (POO-224) and the failure observer stay intact.
   */
  private requestSharedRefresh(refreshToken: string): Promise<AdminRefreshResponse> {
    return this.request<unknown>('/api/auth/refresh', {
      method: 'POST',
      // POO-314: the refresh boundary declares the same device identity as the
      // login that minted the tokens.
      headers: buildAdminDeviceIdentityHeaders(),
      body: { refreshToken },
      deadlineAt: Date.now() + this.requestTimeoutMs,
      redirect: 'manual',
      readResponse: this.readBoundedSupportJson,
    }).then(response => this.readSuccessResponse(response, AdminRefreshResponseSchema));
  }

  async validate(accessToken: string): Promise<AdminValidateResponse> {
    const response = await this.request<unknown>('/api/auth/validate', {
      method: 'POST',
      // POO-314: the validate boundary declares the same device identity.
      headers: buildAdminDeviceIdentityHeaders(),
      accessToken,
    });
    return this.readSuccessResponse(response, AdminValidateResponseSchema);
  }

  async logout(accessToken: string): Promise<void> {
    await this.request('/api/auth/logout', {
      method: 'POST',
      accessToken,
    });
  }

  /**
   * POO-326 U5 (rule 14): log out an EMBEDDED console session. Same endpoint
   * as `logout`, and the `x-logout-client` header names the console client
   * whose session the server should revoke
   * (`enterprise-admin` | `creator-workbench`), per the two-repo contract.
   *
   * Acceptance fix (POO-326, 2026-12-11 staging walkthrough): the logout
   * route's `getLogoutAuth` resolves the side from `x-logout-client` FIRST and
   * reads that side's session from the request's COOKIE header — with the side
   * header present the Bearer path is never consulted (it is the desktop
   * logout path). Sending the console cookie value as the Bearer therefore
   * revoked nothing (server saw no side cookie: "Admin session is no longer
   * valid"). The console session value now rides as a Cookie header, exactly
   * where the side-aware branch reads it.
   */
  async logoutConsoleSession(
    consoleSessionToken: string,
    logoutClient: 'enterprise-admin' | 'creator-workbench',
  ): Promise<void> {
    const cookieName = logoutClient === 'enterprise-admin' ? 'enterprise_session' : 'creator_session';
    await this.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        'x-logout-client': logoutClient,
        Cookie: `${cookieName}=${consoleSessionToken}`,
      },
    });
  }

  /**
   * POO-226 (OBS-FB-03): one-click feedback to polo-admin's public endpoint.
   * `accessToken` is optional — the endpoint takes anonymous submissions, and
   * the body is the package the user confirmed in the dialog verbatim
   * (`support/report-contract.ts`). Like every other request it carries the
   * desktop identity and a trace id, so a refused report shows up in the
   * diagnostic log with the server's request id. A 401/403 here means the
   * token was refused, not the report: `report-client.ts` retries anonymously.
   * Sent with `redirect: 'manual'` like the payment handoff: the public
   * endpoint has no reason to redirect, and following one could carry the
   * Bearer (and the package) to another origin.
   */
  async submitSupportReport(payload: SupportReportPayload, accessToken?: string | null): Promise<SupportReportReceipt> {
    const response = await this.request<unknown>('/api/support/reports', {
      method: 'POST',
      ...(accessToken ? { accessToken } : {}),
      body: payload,
      redirect: 'manual',
    });
    return this.readSuccessResponse(response, SUPPORT_REPORT_RECEIPT_SCHEMA);
  }

  /**
   * POO-343 (POL-358 contract): mirror already-scrubbed error events to
   * polo-admin's public `POST /api/client-errors`. Sent WITHOUT an access
   * token on purpose — the events are not account-bound; the only account
   * trace is the `account_hash` tag each event already carries, the same
   * value the Alibaba Cloud RUM report rode with. Like the feedback endpoint
   * it is anonymous-capable and public, so it goes out with
   * `redirect: 'manual'`: following a redirect could carry the batch to
   * another origin. The answer is a 202 count pair — anything else fails as
   * an ordinary AdminError (a 404 from an admin that predates POL-360 is the
   * caller's ordinary NOT_FOUND, and the sink drops the batch silently).
   */
  async submitClientErrors(events: readonly ClientErrorEventPayload[]): Promise<ClientErrorsReceipt> {
    const response = await this.request<unknown>(CLIENT_ERRORS_PATH, {
      method: 'POST',
      body: { events },
      redirect: 'manual',
    });
    const parsed = CLIENT_ERRORS_RECEIPT_SCHEMA.safeParse(response);
    if (!parsed.success) {
      throw new AdminError('Admin client-errors response is invalid', 'SERVER_ERROR');
    }
    return parsed.data;
  }

  /**
   * POO-437: upload per-turn timing records to polo-admin's lightweight
   * `POST /api/client-timings` — deliberately NOT the client-errors endpoint,
   * which groups and rate-limits by error signature and is the wrong home for
   * routine statistics. The records carry durations, counts and enum values
   * only (validated against the diagnostics whitelist before they were
   * queued); they are not account-bound, so like `submitClientErrors` this
   * goes out anonymously with `redirect: 'manual'` — following a redirect
   * could carry the batch to another origin. The answer is a 202 count pair;
   * anything else fails as an ordinary AdminError — in particular a 404 from
   * an admin that predates the timings endpoint is the caller's signal to
   * back off, not an error to surface.
   */
  async submitClientTimings(records: readonly ClientTimingRecord[]): Promise<ClientTimingsReceipt> {
    const response = await this.request<unknown>(CLIENT_TIMINGS_PATH, {
      method: 'POST',
      body: { records },
      redirect: 'manual',
    });
    const parsed = CLIENT_TIMINGS_RECEIPT_SCHEMA.safeParse(response);
    if (!parsed.success) {
      throw new AdminError('Admin client-timings response is invalid', 'SERVER_ERROR');
    }
    return parsed.data;
  }

  async getBrowserPolicy(accessToken: string, productSpaceId: string, options?: { signal?: AbortSignal }): Promise<BrowserPolicyResponse> {
    const result = await this.request<unknown>(`/api/browser-policy?productSpaceId=${encodeURIComponent(productSpaceId)}`, {method:'GET',accessToken,signal:options?.signal});
    const policy = browserPolicyResponseSchema.parse(result);
    if (policy.productSpaceId !== productSpaceId) throw new AdminError('Browser policy changed ProductSpace','SERVER_ERROR');
    return policy;
  }

  getLlmConnections(accessToken: string, productSpaceId?: string): Promise<AdminLlmConnectionsResponse> {
    const suffix = productSpaceId ? `?productSpaceId=${encodeURIComponent(productSpaceId)}` : '';
    return this.request(`/api/llm-connections${suffix}`, {
      method: 'GET',
      accessToken,
    });
  }

  async listOrganizations(accessToken: string): Promise<ListOrganizationsResponse> {
    const response = await this.request<unknown>('/api/me/organizations', {
      method: 'GET',
      accessToken,
    });
    return this.readSuccessResponse(response, ListOrganizationsResponseSchema);
  }

  /**
   * POO-112: exchanges the current business Bearer for a single-use browser
   * payment handoff ticket bound to this session and one ProductSpace. The
   * response is parsed against the strict four-field ticket DTO — a server
   * that answers with a URL, a token, or any extra field fails closed. The
   * request itself is sent with `redirect: 'manual'`: a handoff endpoint has
   * no reason to redirect, and following one could leak the Bearer onwards.
   */
  async issuePaymentHandoff(accessToken: string, productSpaceId: string): Promise<PaymentHandoffTicket> {
    const data = await this.request<unknown>('/api/auth/payment-handoff/issue', {
      method: 'POST',
      accessToken,
      body: { productSpaceId },
      redirect: 'manual',
    });
    const parsed = PaymentHandoffTicketSchema.safeParse(data);
    if (!parsed.success) {
      throw new AdminError('Admin payment handoff response is invalid', 'SERVER_ERROR');
    }
    return parsed.data;
  }

  /**
   * POO-326: reads the admin-entries display gates (contract C6). The
   * response is parsed tolerantly — `canCreate` and `consoleHandoff` are
   * optional and malformed values degrade to "not supported" at the consumer,
   * never fail the whole read.
   */
  async listAdminEntries(accessToken: string, options?: { signal?: AbortSignal }): Promise<AdminEntries> {
    const data = await this.request<unknown>('/api/me/admin-entries', {
      method: 'GET',
      accessToken,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const parsed = AdminEntriesResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new AdminError('Admin entries response is invalid', 'SERVER_ERROR');
    }
    const { enterprise, creator, consoleHandoff } = parsed.data;
    return {
      enterprise,
      creator,
      ...(consoleHandoff !== undefined ? { consoleHandoff } : {}),
    };
  }

  /**
   * POO-326: exchanges the current business Bearer for a single-use console
   * handoff ticket (polo-admin POL-353, contract C1). Sent with
   * `redirect: 'manual'` and parsed against the strict four-field DTO exactly
   * like the payment handoff: a handoff endpoint never redirects, and a
   * server answer with extra or missing fields fails closed.
   */
  async issueConsoleHandoff(accessToken: string, target: ConsoleHandoffTarget): Promise<ConsoleHandoffTicket> {
    const data = await this.request<unknown>('/api/auth/console-handoff/issue', {
      method: 'POST',
      accessToken,
      body: { target },
      redirect: 'manual',
    });
    const parsed = ConsoleHandoffTicketSchema.safeParse(data);
    if (!parsed.success) {
      throw new AdminError('Admin console handoff response is invalid', 'SERVER_ERROR');
    }
    return parsed.data;
  }

  /**
   * POO-229: exchanges the current business Bearer for a single-use AirDrop
   * single sign-on ticket bound to the signed-in account. Sent with
   * `redirect: 'manual'` like the payment handoff: an issue endpoint never
   * redirects, and following one could leak the Bearer onwards.
   */
  async issueAirdropSsoTicket(accessToken: string, options?: { signal?: AbortSignal }): Promise<AirdropSsoTicket> {
    const data = await this.request<unknown>('/api/auth/sso/airdrop/issue', {
      method: 'POST',
      accessToken,
      body: {},
      redirect: 'manual',
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const parsed = AirdropSsoTicketSchema.safeParse(data);
    if (!parsed.success) {
      throw new AdminError('Admin AirDrop SSO response is invalid', 'SERVER_ERROR');
    }
    return parsed.data;
  }


  /**
   * POO-177 (POL-288 consumer): reads the caller's OWN billing availability
   * for one ProductSpace. Strictly a preflight read — no query, no body, no
   * cache. A response speaking a different contract, an unreadable payload or
   * an answer for a different space fails closed with a dedicated error
   * instead of downgrading into a billing verdict; a missing route (404) is
   * the caller's ordinary NOT_FOUND, never "no quota".
   */
  async getSelfBillingAvailability(
    accessToken: string,
    productSpaceId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SelfBillingAvailabilityResponse> {
    const data = await this.request<unknown>(
      `/api/product-spaces/${encodeURIComponent(productSpaceId)}/billing/self-availability`,
      { method: 'GET', accessToken, signal: options?.signal },
    );
    const parsed = SelfBillingAvailabilityResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new AdminError(
        'Polo Admin speaks a billing contract this client cannot safely understand',
        'billing_contract_unsupported',
        { cause: parsed.error },
      );
    }
    if (parsed.data.productSpaceId !== productSpaceId) {
      throw new AdminError(
        'Admin billing availability belongs to another product space',
        'SERVER_ERROR',
      );
    }
    return parsed.data;
  }

  /**
   * Validates the renderer's manual refresh input at the SDK boundary. The
   * caller (server-core) re-checks every field against its own trusted facts;
   * this parse only fixes the minimal strict shape.
   */
  parseRefreshBillingInput(rawInput: unknown): AdminRefreshBillingRpcInput {
    return AdminRefreshBillingRpcInputSchema.parse(rawInput);
  }
  /**
   * Reads the ProductSpace v1 contract list. A response written for a
   * different contractVersion fails closed with a dedicated error code so the
   * client can block business surfaces instead of guessing.
   */
  async listProductSpaces(accessToken: string): Promise<ListProductSpacesResponse> {
    const response = await this.request<unknown>(
      '/api/me/product-spaces',
      { method: 'GET', accessToken },
    );
    const parsed = ListProductSpacesResponseSchema.safeParse(response);
    if (parsed.success) return parsed.data;
    const rawVersion = response
      && typeof response === 'object'
      && !Array.isArray(response)
      ? (response as Record<string, unknown>).contractVersion
      : undefined;
    if (
      rawVersion !== undefined
      && rawVersion !== PRODUCT_SPACE_CONTRACT_VERSION
    ) {
      throw new AdminError(
        'Polo Admin speaks a ProductSpace contract this client cannot safely understand',
        'product_space_contract_unsupported',
      );
    }
    throw new AdminError('ProductSpace list response is invalid', 'SERVER_ERROR');
  }

  /**
   * Reads the unified ProductSpace Catalog and validates it against the
   * trusted space summary at the client boundary. A valid DTO for another
   * ProductSpace is rejected, never hydrated.
   */
  async getProductSpaceCatalog(
    accessToken: string,
    context: TrustedProductSpaceSummary,
    knownRevision?: string,
  ): Promise<TrustedProductSpaceCatalog | { notModified: true }> {
    const query = new URLSearchParams();
    if (knownRevision) query.set('revision', knownRevision);
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const response = await this.request<unknown>(
      `${createProductSpaceCatalogPath(context.id)}${suffix}`,
      { method: 'GET', accessToken, allowNotModified: true },
    );
    if (response === undefined) return { notModified: true };
    try {
      return parseProductSpaceCatalogResponseForProductSpace(response, context);
    } catch (error) {
      if (error instanceof ProductSpaceResponseScopeError || error instanceof ProductSpaceResponsePathError) {
        throw new AdminError(
          'ProductSpace catalog response failed the space boundary check',
          'SERVER_ERROR',
          { cause: error },
        );
      }
      const rawVersion = response
        && typeof response === 'object'
        && !Array.isArray(response)
        ? (response as Record<string, unknown>).contractVersion
        : undefined;
      if (
        rawVersion !== undefined
        && rawVersion !== PRODUCT_SPACE_CONTRACT_VERSION
      ) {
        throw new AdminError(
          'Polo Admin speaks a ProductSpace contract this client cannot safely understand',
          'product_space_contract_unsupported',
        );
      }
      throw new AdminError('ProductSpace catalog response is invalid', 'SERVER_ERROR', { cause: error });
    }
  }

  /**
   * Changes the current member's opt-in, then reads the complete authoritative
   * Catalog. A mutation revision never certifies the pre-mutation entry set.
   * Main owns the previously trusted tuple set, including withdrawn Skills
   * whose disable command must still converge to off.
   */
  async setProductSpaceSkillEnablement(
    accessToken: string,
    context: TrustedProductSpaceSummary,
    catalog: TrustedProductSpaceCatalog | undefined,
    artifactInstanceId: ArtifactInstanceId,
    enabled: boolean,
    trustedArtifactInstanceIds: ReadonlySet<string>,
  ) {
    if (!trustedArtifactInstanceIds.has(artifactInstanceId)) {
      throw new AdminError('Skill enablement requires a previously trusted tuple', 'FORBIDDEN');
    }
    if (enabled) {
      const trustedCatalog = catalog
        ? parseProductSpaceCatalogResponseForProductSpace(catalog, context)
        : undefined;
      const entry = trustedCatalog?.entries.find(candidate => (
        candidate.kind === 'skill' && candidate.artifactInstanceId === artifactInstanceId
      ));
      if (context.accessMode !== 'active' || !entry || entry.availability !== 'available') {
        throw new AdminError('A current available Skill is required for enablement', 'FORBIDDEN');
      }
    }
    const response = await this.request<unknown>(
      createSkillEnablementPath(context.id, artifactInstanceId),
      { method: 'PUT', accessToken, body: { enabled } },
    );
    let mutation;
    try {
      mutation = UpdateSkillEnablementResponseSchema.parse(response);
      if (mutation.productSpaceId !== context.id || mutation.artifactInstanceId !== artifactInstanceId) {
        throw new Error('Skill enablement response tuple changed');
      }
    } catch (error) {
      throw new AdminError('Skill enablement response failed its scope boundary', 'SERVER_ERROR', { cause: error });
    }
    // A concurrent opposite write may already have won. The backend reports
    // that fact; do not echo the requested boolean or patch cached entries.
    const freshCatalog = await this.getProductSpaceCatalog(accessToken, context);
    if ('notModified' in freshCatalog) {
      throw new AdminError('A full Catalog is required after Skill enablement', 'SERVER_ERROR');
    }
    return { mutation, catalog: freshCatalog };
  }

  /**
   * Resolves one exact Catalog entry for launch. The response is checked
   * against both the trusted ProductSpace summary and the fresh Catalog used
   * for this request, so an old id or a cross-space response fails closed.
   */
  async resolveProductSpaceLaunch(
    accessToken: string,
    context: TrustedProductSpaceSummary,
    catalog: TrustedProductSpaceCatalog,
    catalogEntryId: CatalogEntryId,
    input: ResolveLaunchRequest,
  ): Promise<ResolveLaunchResponse> {
    const response = await this.request<unknown>(
      createResolveLaunchPath(context.id, catalogEntryId),
      { method: 'POST', accessToken, body: input },
    );
    try {
      return parseResolveLaunchResponseForProductSpace(
        response,
        context,
        catalog,
        catalogEntryId,
      );
    } catch (error) {
      const rawVersion = response
        && typeof response === 'object'
        && !Array.isArray(response)
        ? (response as Record<string, unknown>).contractVersion
        : undefined;
      if (
        rawVersion !== undefined
        && rawVersion !== PRODUCT_SPACE_CONTRACT_VERSION
      ) {
        throw new AdminError(
          'Polo Admin speaks a ProductSpace contract this client cannot safely understand',
          'product_space_contract_unsupported',
        );
      }
      throw new AdminError(
        'ProductSpace launch response failed the Catalog boundary check',
        'SERVER_ERROR',
        { cause: error },
      );
    }
  }

  /** Original Main-owned actor/space/turn tuple; no renderer account selector. */
  async beginSkillTurn(accessToken: string, accountId: string, productSpaceId: string, input: SkillTurnBegin): Promise<SkillTurnReceipt> {
    const request = SkillTurnBeginSchema.parse(input);
    const raw = await this.request<unknown>(`/api/product-spaces/${encodeURIComponent(productSpaceId)}/skills/turns`, { method: 'POST', accessToken, body: request });
    return this.parseSkillTurnReceipt(raw, accountId, productSpaceId, request, 'active');
  }

  async operateSkillTurn(accessToken: string, original: SkillTurnReceipt, operation: 'authorize' | 'finish'): Promise<SkillTurnReceipt> {
    const receipt = SkillTurnReceiptSchema.parse(original);
    const input = SkillTurnOperationSchema.parse({ contractVersion: receipt.contractVersion, turnId: receipt.turnId });
    const raw = await this.request<unknown>(`/api/product-spaces/${encodeURIComponent(receipt.productSpaceId)}/skills/turns/${encodeURIComponent(receipt.receiptId)}/${operation}`, { method: 'POST', accessToken, body: input });
    const result = this.parseSkillTurnReceipt(raw, receipt.accountId, receipt.productSpaceId, receipt, operation === 'finish' ? 'finished' : 'active');
    if (result.receiptId !== receipt.receiptId || result.version !== receipt.version || result.issuedAt !== receipt.issuedAt || result.expiresAt !== receipt.expiresAt) throw new AdminError('Skill turn receipt identity changed', 'SERVER_ERROR');
    return result;
  }

  private parseSkillTurnReceipt(raw: unknown, accountId: string, productSpaceId: string, expected: SkillTurnBegin, state: SkillTurnReceipt['state']): SkillTurnReceipt {
    try {
      const receipt = SkillTurnReceiptSchema.parse(raw);
      if (receipt.accountId !== accountId || receipt.productSpaceId !== productSpaceId || receipt.turnId !== expected.turnId || receipt.subjectKind !== expected.subjectKind || receipt.subjectId !== expected.subjectId || receipt.versionId !== expected.versionId || receipt.checksum !== expected.checksum || receipt.state !== state || (state === 'active' && Date.parse(receipt.expiresAt) <= Date.now())) throw new Error('Skill turn scope or lifetime changed');
      return receipt;
    } catch (cause) { throw new AdminError('Skill turn response failed its immutable boundary', 'SERVER_ERROR', { cause }); }
  }

  async getAppCatalog(
    accessToken: string,
    organizationId: string,
    appConfigVersion?: string,
  ): Promise<AppCatalogFetchResult> {
    const query = new URLSearchParams();
    if (appConfigVersion) query.set('version', appConfigVersion);
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/apps${suffix}`,
      {
      method: 'GET',
      accessToken,
      allowNotModified: true,
      },
    );
    if (response === undefined) return { notModified: true };
    const catalog = this.readSuccessResponse(response, AppCatalogResponseSchema);
    if (catalog.apps.some(app => app.organizationId !== organizationId)) {
      throw new AdminError(
        'Admin app catalog contains an app from another organization',
        'SERVER_ERROR',
      );
    }
    return { notModified: false, ...catalog };
  }

  async getAppReleaseDownload(
    accessToken: string,
    organizationId: string,
    appId: string,
    releaseId: string,
  ): Promise<AppReleaseDownload> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}`
        + `/apps/${encodeURIComponent(appId)}`
        + `/releases/${encodeURIComponent(releaseId)}/download`,
      { method: 'POST', accessToken },
    );
    return this.readSuccessResponse(response, AppReleaseDownloadSchema);
  }

  async createPlatformApp(accessToken: string, organizationId: string, input: {
    name: string; visibility: 'all_members'; deliveryMode: 'remote_url' | 'local_bundle'; remoteUrl?: string
  }): Promise<AdminPlatformApp> {
    const response = await this.request<unknown>(`/api/organizations/${encodeURIComponent(organizationId)}/admin/apps`, {
      method: 'POST', accessToken, body: {
        name: input.name, deliveryMode: input.deliveryMode, remoteUrl: input.remoteUrl,
        visibilityPolicy: input.visibility, status: input.deliveryMode === 'remote_url' ? 'active' : 'draft',
      },
    });
    const parsed = z.object({ app: AdminPlatformAppSchema }).safeParse(response);
    if (!parsed.success || parsed.data.app.organizationId !== organizationId) throw new AdminError('Invalid App create response', 'SERVER_ERROR');
    const app = parsed.data.app;
    return app;
  }

  async listPlatformAppReleases(accessToken: string, organizationId: string, appId: string): Promise<AdminPlatformRelease[]> {
    const response = await this.request<unknown>(`/api/organizations/${encodeURIComponent(organizationId)}/admin/apps/${encodeURIComponent(appId)}/releases`, { method: 'GET', accessToken });
    const parsed = z.object({ releases: z.array(AdminPlatformReleaseSchema) }).safeParse(response);
    if (!parsed.success || parsed.data.releases.some(release => release.appId !== appId)) throw new AdminError('Invalid Release list response', 'SERVER_ERROR');
    return parsed.data.releases;
  }

  async createPlatformRelease(
    accessToken: string,
    organizationId: string,
    appId: string,
    input: AdminPlatformReleaseInput,
  ): Promise<{ release: AdminPlatformRelease; upload: AdminSignedUpload }> {
    const response = await this.request<unknown>(`/api/organizations/${encodeURIComponent(organizationId)}/admin/apps/${encodeURIComponent(appId)}/releases`, {
      method: 'POST', accessToken, body: input,
    });
    const parsed = AdminPlatformReleaseCreatedResponseSchema.safeParse(response);
    if (
      !parsed.success
      || parsed.data.release.appId !== appId
      || parsed.data.release.version !== input.version
    ) throw new AdminError('Invalid Release create response', 'SERVER_ERROR');
    return parsed.data;
  }

  async completeAndPublishPlatformRelease(accessToken: string, organizationId: string, appId: string, releaseId: string): Promise<void> {
    const base = `/api/organizations/${encodeURIComponent(organizationId)}/admin/apps/${encodeURIComponent(appId)}/releases/${encodeURIComponent(releaseId)}`;
    await this.request(`${base}/upload-complete`, { method: 'POST', accessToken, body: {} });
    await this.request(`${base}/publish`, { method: 'POST', accessToken, body: {} });
  }

  async uploadPlatformReleaseBundle(accessToken: string, upload: AdminSignedUpload, bundle: Uint8Array): Promise<void> {
    const body = bundle.buffer.slice(bundle.byteOffset, bundle.byteOffset + bundle.byteLength) as ArrayBuffer
    const response = await fetch(upload.url, {
      method: 'PUT',
      headers: { ...upload.headers, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/zip' },
      body,
    });
    if (!response.ok) throw new AdminError('Signed Bundle upload failed', 'NETWORK_ERROR');
  }

  async createOrganization(
    accessToken: string,
    input: CreateOrganizationInput,
  ): Promise<CreateOrganizationResponse> {
    const response = await this.request<unknown>('/api/organizations', {
      method: 'POST',
      accessToken,
      headers: { 'Idempotency-Key': input.idempotencyKey },
      body: input,
    });
    return this.readSuccessResponse(response, CreateOrganizationResponseSchema);
  }

  async previewOrganizationJoin(token: string): Promise<OrganizationJoinPreview> {
    const response = await this.request<unknown>(
      `/api/join/${encodeURIComponent(token)}/preview`,
      { method: 'GET' },
    );
    return this.readSuccessResponse(response, OrganizationJoinPreviewSchema);
  }

  async acceptOrganizationJoin(
    accessToken: string,
    token: string,
  ): Promise<AcceptOrganizationJoinResponse> {
    const response = await this.request<unknown>(
      `/api/join/${encodeURIComponent(token)}/accept`,
      { method: 'POST', accessToken },
    );
    return this.readSuccessResponse(response, AcceptOrganizationJoinResponseSchema);
  }

  async listOrganizationMembers(
    accessToken: string,
    organizationId: string,
  ): Promise<{ members: OrganizationMember[] }> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/members`,
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, ListOrganizationMembersResponseSchema);
  }

  async listOrganizationInvitations(
    accessToken: string,
    organizationId: string,
  ): Promise<{ invitations: OrganizationInvitation[] }> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/invitations`,
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, ListOrganizationInvitationsResponseSchema);
  }

  async createOrganizationInvitation(
    accessToken: string,
    organizationId: string,
    input: CreateOrganizationInvitationInput,
  ): Promise<CreateOrganizationInvitationResponse> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/invitations`,
      { method: 'POST', accessToken, body: input },
    );
    return this.readSuccessResponse(response, CreateOrganizationInvitationResponseSchema);
  }

  async cancelOrganizationInvitation(
    accessToken: string,
    organizationId: string,
    invitationId: string,
  ): Promise<{ invitation: Pick<OrganizationInvitation, 'id' | 'status' | 'cancelledAt'> }> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}`,
      { method: 'DELETE', accessToken },
    );
    return this.readSuccessResponse(response, OrganizationInvitationMutationResponseSchema);
  }

  async createOrganizationJoinLink(
    accessToken: string,
    organizationId: string,
    input: CreateOrganizationJoinLinkInput,
  ): Promise<CreateOrganizationJoinLinkResponse> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/join-links`,
      { method: 'POST', accessToken, body: input },
    );
    return this.readSuccessResponse(response, CreateOrganizationJoinLinkResponseSchema);
  }

  async revokeOrganizationJoinLink(
    accessToken: string,
    organizationId: string,
    joinLinkId: string,
  ): Promise<{ joinLink: Pick<OrganizationJoinLink, 'id' | 'status' | 'revokedAt'> }> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/join-links/${encodeURIComponent(joinLinkId)}`,
      { method: 'DELETE', accessToken },
    );
    return this.readSuccessResponse(response, OrganizationJoinLinkMutationResponseSchema);
  }

  async updateOrganizationMember(
    accessToken: string,
    organizationId: string,
    memberId: string,
    input: UpdateOrganizationMemberInput,
  ): Promise<{ membership: OrganizationMembership }> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(memberId)}`,
      { method: 'PATCH', accessToken, body: input },
    );
    return this.readSuccessResponse(response, OrganizationMemberMutationResponseSchema);
  }

  async removeOrganizationMember(
    accessToken: string,
    organizationId: string,
    memberId: string,
    reason?: string,
  ): Promise<{ membership: OrganizationMembership }> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(memberId)}`,
      {
        method: 'DELETE',
        accessToken,
        body: reason ? { reason } : {},
      },
    );
    return this.readSuccessResponse(response, OrganizationMemberMutationResponseSchema);
  }

  async getCreatorArtifactCapabilities(
    accessToken: string,
  ): Promise<CreatorArtifactCapability> {
    const response = await this.request<unknown>('/api/capabilities', {
      method: 'GET',
      accessToken,
    });
    return this.readSuccessResponse(response, CreatorArtifactCapabilitySchema);
  }

  /**
   * Read the generativeUI section of /api/capabilities. The section and its
   * `inline` field are both optional — absent means enabled (backward
   * compatible with servers predating the flag). Callers should feed the
   * result into setGenerativeUiRemoteCapability to refresh the toggle cache.
   */
  async getGenerativeUiCapability(
    accessToken: string,
  ): Promise<GenerativeUiCapability> {
    const response = await this.request<unknown>('/api/capabilities', {
      method: 'GET',
      accessToken,
    });
    return this.readSuccessResponse(response, GenerativeUiCapabilitySchema);
  }

  async listCreatorArtifacts(
    accessToken: string,
    input: {
      organizationId: string;
      type?: 'web_app' | 'skill';
      includeDrafts?: boolean;
      cursor?: string;
    },
  ): Promise<CreatorArtifactCatalogPage> {
    const search = new URLSearchParams();
    if (input.type) search.set('type', input.type);
    if (input.includeDrafts) search.set('includeDrafts', 'true');
    if (input.cursor) search.set('cursor', input.cursor);
    search.set('capability', 'creatorSkillArtifacts');
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(input.organizationId)}/artifacts?${search}`,
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, CreatorArtifactCatalogPageSchema);
  }

  async getCreatorArtifact(
    accessToken: string,
    organizationId: string,
    artifactId: string,
    version?: string,
    referencePath?: string,
  ): Promise<CreatorArtifactDetail> {
    const search = new URLSearchParams();
    if (version) search.set('version', version);
    if (referencePath) search.set('referencePath', referencePath);
    const suffix = search.size > 0 ? `?${search}` : '';
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(artifactId)}${suffix}`,
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, CreatorArtifactDetailSchema);
  }

  async createCreatorArtifact(
    accessToken: string,
    input: CreateCreatorArtifactInput,
  ): Promise<{ artifact: CreatorArtifact; replayed?: boolean }> {
    const response = await this.request<unknown>(
      `/api/organizations/${encodeURIComponent(input.organizationId)}/artifacts`,
      {
        method: 'POST',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
        // The creator-artifact endpoint is the dedicated Skill creation
        // endpoint. `type` remains in the renderer/RPC DTO to make that
        // boundary explicit, but it is intentionally not serialized: POL-59
        // rejects unknown body fields with a strict schema.
        body: { slug: input.slug },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactMutationResponseSchema);
  }

  async deleteCreatorArtifactDraft(
    accessToken: string,
    organizationId: string,
    artifactId: string,
    idempotencyKey: string,
  ): Promise<{ artifact: CreatorArtifact; replayed?: boolean }> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(artifactId)}`,
      {
        method: 'DELETE',
        accessToken,
        headers: { 'Idempotency-Key': idempotencyKey },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactMutationResponseSchema);
  }

  async createCreatorArtifactVersion(
    accessToken: string,
    input: CreateCreatorArtifactVersionInput,
  ): Promise<{
    version: CreatorArtifactManagerVersion;
    replayed?: boolean;
  }> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions`,
      {
        method: 'POST',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
        body: {
          version: input.version,
          ...(input.changelog ? { changelog: input.changelog } : {}),
        },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactVersionCreatedResponseSchema);
  }

  async getCreatorSkillArchivePolicy(
    accessToken: string,
  ): Promise<SkillArchivePolicy> {
    const response = await this.request<unknown>('/api/artifact-policies/skill', {
      method: 'GET',
      accessToken,
    });
    return this.readSuccessResponse(response, SkillArchivePolicySchema);
  }

  /**
   * Server-issued web_app artifact policy. The schema's max bounds are the
   * client hard caps — a response above HARD_WEBAPP_BUNDLE_POLICY fails
   * validation here rather than loosening the installer's ceiling (callers
   * further clamp through clampWebAppArtifactPolicy).
   */
  async getWebAppArtifactPolicy(
    accessToken: string,
  ): Promise<{ enabled: boolean; maxBundleBytes: number; maxFileCount: number }> {
    const response = await this.request<unknown>('/api/artifact-policies/web_app', {
      method: 'GET',
      accessToken,
    });
    return this.readSuccessResponse(response, WebAppArtifactPolicySchema);
  }

  async createCreatorSkillUploadGrant(
    accessToken: string,
    input: {
      organizationId: string;
      artifactId: string;
      version: string;
      sizeBytes: number;
      archiveChecksum: string;
      idempotencyKey: string;
    },
  ): Promise<CreatorSkillUploadGrant> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions/${encodeURIComponent(input.version)}/uploads`,
      {
        method: 'POST',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
        body: {
          sizeBytes: input.sizeBytes,
          archiveChecksum: input.archiveChecksum,
        },
      },
    );
    return this.readSuccessResponse(response, CreatorSkillUploadGrantSchema);
  }

  async completeCreatorSkillUpload(
    accessToken: string,
    input: {
      organizationId: string;
      artifactId: string;
      version: string;
      uploadGeneration: number;
      sizeBytes: number;
      archiveChecksum: string;
      idempotencyKey: string;
    },
  ): Promise<CreatorArtifactManagerVersion> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions/${encodeURIComponent(input.version)}/upload-complete`,
      {
        method: 'POST',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
        body: {
          uploadGeneration: input.uploadGeneration,
          sizeBytes: input.sizeBytes,
          archiveChecksum: input.archiveChecksum,
        },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactVersionSchema);
  }

  async triggerCreatorSkillValidation(
    accessToken: string,
    input: {
      artifactId: string;
      version: string;
    },
  ): Promise<CreatorArtifactManagerVersion> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions/${encodeURIComponent(input.version)}/validate`,
      {
        method: 'POST',
        accessToken,
      },
    );
    // POL-59 returns the validated artifact alongside the version and
    // validation diagnostics. The desktop transport keeps the version as its
    // stable operation result and deliberately strips the extra fields.
    return this.readSuccessResponse(
      response,
      CreatorArtifactVersionMutationResponseSchema,
    ).version;
  }

  async publishCreatorArtifactVersion(
    accessToken: string,
    input: {
      organizationId: string;
      artifactId: string;
      version: string;
      idempotencyKey: string;
    },
  ): Promise<{ version: CreatorArtifactManagerVersion; replayed?: boolean }> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions/${encodeURIComponent(input.version)}/publish`,
      {
        method: 'POST',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactVersionMutationResponseSchema);
  }

  async deleteCreatorArtifactVersionDraft(
    accessToken: string,
    input: {
      organizationId: string;
      artifactId: string;
      version: string;
      idempotencyKey: string;
    },
  ): Promise<{ version: CreatorArtifactManagerVersion; replayed?: boolean }> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions/${encodeURIComponent(input.version)}`,
      {
        method: 'DELETE',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactVersionMutationResponseSchema);
  }

  async setCreatorArtifactArchived(
    accessToken: string,
    input: {
      organizationId: string;
      artifactId: string;
      archived: boolean;
      idempotencyKey: string;
    },
  ): Promise<{ artifact: CreatorArtifact; replayed?: boolean }> {
    const action = input.archived ? 'archive' : 'restore';
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/${action}`,
      {
        method: 'POST',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactMutationResponseSchema);
  }

  async revokeCreatorArtifactVersion(
    accessToken: string,
    input: {
      organizationId: string;
      artifactId: string;
      version: string;
      reason: string;
      idempotencyKey: string;
    },
  ): Promise<{ version: CreatorArtifactManagerVersion; replayed?: boolean }> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions/${encodeURIComponent(input.version)}/revoke`,
      {
        method: 'POST',
        accessToken,
        headers: { 'Idempotency-Key': input.idempotencyKey },
        body: { reason: input.reason },
      },
    );
    return this.readSuccessResponse(response, CreatorArtifactVersionMutationResponseSchema);
  }

  async getCreatorSkillDownloadGrant(
    accessToken: string,
    input: {
      organizationId: string;
      artifactId: string;
      version: string;
    },
  ): Promise<CreatorSkillDownloadGrant> {
    const response = await this.request<unknown>(
      `/api/artifacts/${encodeURIComponent(input.artifactId)}/versions/${encodeURIComponent(input.version)}/download`,
      { method: 'POST', accessToken },
    );
    return this.readSuccessResponse(response, CreatorSkillDownloadGrantSchema);
  }

  async getCreatorSkillSafetyStatus(
    accessToken: string,
    input: {
      artifactId: string;
      version: string;
      archiveChecksum: string;
    },
  ): Promise<CreatorSkillSafetyStatus> {
    const canonicalChecksum = input.archiveChecksum.toLowerCase().replace(/^sha256:/, '');
    const response = await this.request<unknown>('/api/installed-artifacts/status', {
      method: 'POST',
      accessToken,
      body: {
        identities: [{
          ...input,
          archiveChecksum: `sha256:${canonicalChecksum}`,
        }],
      },
    });
    const batch = this.readSuccessResponse(response, CreatorSkillSafetyStatusBatchSchema);
    if (batch.statuses.length !== 1) {
      throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    }
    const status = CreatorSkillSafetyStatusSchema.parse(batch.statuses[0]);
    if (
      status.artifactId !== input.artifactId
      || status.version !== input.version
      || status.archiveChecksum !== canonicalChecksum
    ) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    return status;
  }

  /**
   * POL-102: starts one trusted App Run. Identity fields are
   * capability-re-derived by the caller; payer/price stay server-side.
   */
  async startAppRun(
    accessToken: string,
    input: AdminStartAppRunInput,
    options?: { signal?: AbortSignal },
  ): Promise<AdminStartAppRunResponse> {
    return this.startBillingRun(accessToken, input, options);
  }

  async startAssistantRun(
    accessToken: string,
    input: { runId: string; productSpaceId: string; subjectKind: 'polo_assistant' },
    options?: { signal?: AbortSignal },
  ): Promise<AdminStartAppRunResponse> {
    return this.startBillingRun(accessToken, input, options);
  }

  private async startBillingRun(
    accessToken: string,
    input: AdminStartAppRunInput | { runId: string; productSpaceId: string; subjectKind: 'polo_assistant' },
    options?: { signal?: AbortSignal },
  ): Promise<AdminStartAppRunResponse> {
    const response = await this.request<unknown>('/api/billing/runs', {
      method: 'POST',
      accessToken,
      body: input,
      signal: options?.signal,
    });
    const result = this.readSuccessResponse(response, AdminStartAppRunResponseSchema);
    if (result.run.runId !== input.runId) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    if (result.run.status !== 'running') throw new AdminError('This App run is already finalized', 'run_finalized');
    return { run: { runId: result.run.runId, status: result.run.status } };
  }

  /**
   * POO-408 (POO-194 route A): the single combined assistant preparation —
   * one idempotent POST carries both the start and the admission, so a client
   * that holds the capability can no longer land between the two stages.
   * Identity is echoed and compared: a response naming another run or another
   * request fails closed instead of binding billing to a foreign run. A
   * deterministic start refusal rides `details.assistantPreparation` (read by
   * `readSafeErrorDetails`).
   */
  async prepareAssistantRequest(
    accessToken: string,
    input: { runId: string; admission: BillingAssistantPreparationInput['admission'] },
    options?: { signal?: AbortSignal },
  ): Promise<AdminAssistantPreparationResponse> {
    const response = await this.request<unknown>('/api/billing/assistant-requests', {
      method: 'POST',
      accessToken,
      body: { runId: input.runId, admission: input.admission },
      signal: options?.signal,
    });
    const result = this.readSuccessResponse(response, AdminAssistantPreparationResponseSchema);
    if (result.runId !== input.runId || result.request.requestId !== input.admission.requestId) {
      throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    }
    return {
      request: {
        requestId: result.request.requestId,
        state: result.request.state,
        providerCorrelation: result.request.providerCorrelation,
      },
      idempotent: result.idempotent,
      runId: result.runId,
    };
  }

  /** Read an original admission without creating it or returning transport secrets. */
  async getAppRequest(accessToken: string, runId: string, requestId: string, options?: { signal?: AbortSignal }): Promise<AdminGetAppRequestResponse> {
    const response = await this.request<unknown>(`/api/billing/runs/${encodeURIComponent(runId)}/requests/${encodeURIComponent(requestId)}`, { method: 'GET', accessToken, signal: options?.signal });
    const result = this.readSuccessResponse(response, AdminGetAppRequestResponseSchema);
    if (result.request.requestId !== requestId) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    return result;
  }

  /** Private Host-only admission. Never forward this response to an App. */
  async admitAppRequest(accessToken: string, runId: string, input: AdminAdmitAppRequestInput, options?: { signal?: AbortSignal }): Promise<AdminAdmitAppRequestResponse> {
    const response = await this.request<unknown>(`/api/billing/runs/${encodeURIComponent(runId)}/requests`, { method: 'POST', accessToken, body: input, signal: options?.signal });
    const result = this.readSuccessResponse(response, AdminAdmitAppRequestResponseSchema);
    if (result.request.requestId !== input.requestId) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    return result;
  }

  /** POL-102: records one idempotent (runId, requestId) usage receipt. */
  async recordAppUsage(
    accessToken: string,
    input: AdminRecordAppUsageInput,
    options?: { signal?: AbortSignal },
  ): Promise<AdminRecordAppUsageResponse> {
    const response = await this.request<unknown>('/api/billing/usage', {
      method: 'POST',
      accessToken,
      body: input,
      signal: options?.signal,
    });
    const result = this.readSuccessResponse(response, AdminRecordAppUsageResponseSchema);
    if ((input.providerObservation !== undefined || input.outputDisposition !== undefined) && result.settlement === undefined) throw new AdminError('Canonical settlement acknowledgement is missing', 'SERVER_ERROR');
    if (result.settlement === 'pending') {
      if (result.request?.requestId !== input.requestId) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
      return { runId: input.runId, requestId: input.requestId, recorded: result.recorded, settlement: 'pending' };
    }
    if (result.resolution === 'platform_absorbed') {
      if (result.request?.requestId !== input.requestId || result.settlement !== 'no_charge') throw new AdminError('Admin resolution identity is invalid', 'SERVER_ERROR');
      return { runId: input.runId, requestId: input.requestId, recorded: result.recorded, settlement: 'no_charge', resolution: result.resolution };
    }
    if (result.receipt === null) throw new AdminError('requestId belongs to legacy usage', 'idempotency_conflict');
    if (result.receipt.requestId !== input.requestId) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    return { runId: input.runId, requestId: result.receipt.requestId, recorded: result.recorded, ...(result.settlement ? { settlement: result.settlement } : {}) };
  }

  /** POL-102: finishes an App Run with an idempotent terminal status. */
  async finishAppRun(
    accessToken: string,
    runId: string,
    input: AdminFinishAppRunInput,
    options?: { signal?: AbortSignal },
  ): Promise<AdminFinishAppRunResponse> {
    const response = await this.request<unknown>(
      `/api/billing/runs/${encodeURIComponent(runId)}`,
      { method: 'PATCH', accessToken, body: input, signal: options?.signal },
    );
    const result = this.readSuccessResponse(response, AdminFinishAppRunResponseSchema);
    if (result.run.runId !== runId || result.run.status !== input.status) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    return { runId: result.run.runId, status: result.run.status, ...(result.settlement ? { settlement: result.settlement } : {}) };
  }

  /**
   * POO-409 W7 (POO-194 route A): one single-round-trip assistant settlement —
   * the idempotent usage report plus the caller's terminal decision, so a
   * deployment advertising the settlement contract no longer pays the separate
   * finish round trip. The path owns the run identity and the body's usage
   * names the same one, so no second identity can be smuggled past the schema.
   *
   * A deterministic refusal of the run's closure after the usage was banked
   * arrives as 409 `run_finalized` carrying the settled acknowledgement in
   * `details.assistantSettlement`: the report itself succeeded and replays
   * idempotently, so the validated acknowledgement IS the answer and is
   * returned instead of being lost. The request is never replayed to discover
   * what happened — only a validated annex may bank the fact, anything else
   * keeps failing and leaves the decision to the recovery path.
   */
  async settleAssistantRequest(
    accessToken: string,
    input: BillingAssistantSettlementInput,
    options?: { signal?: AbortSignal },
  ): Promise<AdminSettleAssistantRunResponse> {
    const body: BillingAssistantSettlementInput = { usage: input.usage, ...(input.status !== undefined ? { status: input.status } : {}) };
    let result: z.infer<typeof AdminAssistantSettlementResponseSchema>;
    try {
      const response = await this.request<unknown>(
        `/api/billing/assistant-requests/${encodeURIComponent(input.usage.runId)}/settlement`,
        { method: 'POST', accessToken, body, signal: options?.signal },
      );
      result = this.readSuccessResponse(response, AdminAssistantSettlementResponseSchema);
    } catch (error) {
      const settled = error instanceof AdminError
        && error.errorCode === 'run_finalized' && error.status === 409
        ? readAssistantSettlementAcknowledgement(error.details?.assistantSettlement)
        : undefined;
      if (!settled) throw error;
      result = settled;
    }
    if (result.settlement === 'pending') {
      if (result.request?.requestId !== input.usage.requestId || result.receipt !== null) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
      return { runId: input.usage.runId, requestId: input.usage.requestId, recorded: result.recorded, settlement: 'pending' };
    }
    if (result.resolution === 'platform_absorbed') {
      if (result.request?.requestId !== input.usage.requestId || result.settlement !== 'no_charge' || result.receipt !== null) throw new AdminError('Admin resolution identity is invalid', 'SERVER_ERROR');
      return {
        runId: input.usage.runId, requestId: input.usage.requestId, recorded: result.recorded, settlement: 'no_charge', resolution: result.resolution,
        ...(result.run ? { run: result.run } : {}),
      };
    }
    if (result.receipt === null) throw new AdminError('requestId belongs to legacy usage', 'idempotency_conflict');
    if (result.receipt.requestId !== input.usage.requestId) throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    return {
      runId: input.usage.runId,
      requestId: result.receipt.requestId,
      recorded: result.recorded,
      ...(result.settlement ? { settlement: result.settlement } : {}),
      ...(result.run ? { run: result.run } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Project context (POO-196) — the enterprise project-asset control plane on
  // Polo Admin. Metadata and grants ride the admin Bearer; bytes go directly
  // between the local device and object storage through the short-lived URLs
  // these responses carry. Every response is validated against the generated
  // contract schema — an off-contract body fails closed. Paths all hang off
  // /api/project-context/{productSpaceId}; pc_* error codes survive into
  // AdminError.errorCode via the ADMIN_ERROR_CODES registration above.
  // -------------------------------------------------------------------------

  private projectContextPath(productSpaceId: string, suffix: string, projectId?: string): string {
    // POO-205 PC v2: the project (inside the organization space) owns the
    // asset scope; the admin route validates project ⊆ organization ⊕ membership.
    // Callers may pass a suffix that already carries its own query string
    // (`/assets?view=active&limit=50`); joining with another '?' would plant
    // a literal '?' INSIDE the previous value (limit=50?projectId=...) and
    // fail the admin route's strict schema with a 400.
    const joiner = suffix.includes('?') ? '&' : '?';
    const query = projectId ? `${joiner}projectId=${encodeURIComponent(projectId)}` : '';
    return `/api/project-context/${encodeURIComponent(productSpaceId)}${suffix}${query}`;
  }

  private static projectContextQuery(
    params: Record<string, string | number | undefined>,
  ): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const encoded = search.toString();
    return encoded ? `?${encoded}` : '';
  }

  /** GET /api/project-context/{id}/capabilities — feature gate, role and
   * limits. Parsed through the COMPAT projection (POO-215 U6): an older
   * admin (poo196-contract-r2) answers without the `parsing` block and the
   * client must keep working — the upload UI degrades to static copy. */
  async getProjectContextCapabilities(accessToken: string, productSpaceId: string, projectId: string): Promise<PcCapabilitiesCompat> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, '/capabilities', projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcCapabilitiesCompatSchema);
  }

  /** POST /api/project-context/{id}/assets/{assetId}/index-retry — POO-215
   * U5: re-queue the index pipeline for ONE failed asset. Response shape is
   * the rebuild `{ jobId }` (contract C4: no new error code, no new schema). */
  async retryProjectContextIndex(accessToken: string, productSpaceId: string, projectId: string, assetId: string): Promise<PcRebuildResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/index-retry`, projectId),
      { method: 'POST', accessToken, body: {} },
    );
    return this.readSuccessResponse(response, PcRebuildResponseSchema);
  }

  /** GET /api/project-context/{id}/summary — bounded project overview. */
  async getProjectContextSummary(accessToken: string, productSpaceId: string, projectId: string): Promise<PcSummaryResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, '/summary', projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcSummaryResponseSchema);
  }

  /** GET /api/project-context/{id}/assets — paged list; undefined query values are not encoded. */
  async listProjectContextAssets(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    query: {
      view?: string;
      tag?: string;
      pinned?: string;
      /** Current-version processing state filter, applied before pagination. */
      processing?: string;
      /** POO-261 r1: `"true"` keeps only files whose CURRENT version is a
       * fact source; `"false"` filters nothing (same as absent). The list
       * RESPONSE shape is unchanged — no parse projection needed. */
      factSource?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<PcAssetListResponse> {
    const suffix = AdminClient.projectContextQuery({
      view: query.view,
      tag: query.tag,
      pinned: query.pinned,
      processing: query.processing,
      factSource: query.factSource,
      q: query.q,
      limit: query.limit,
      cursor: query.cursor,
    });
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets${suffix}`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcAssetListResponseSchema);
  }

  /** POST /api/project-context/{id}/assets — declares the asset, returns the first upload grant. */
  async createProjectContextAsset(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    input: PcCreateAssetInput,
  ): Promise<PcUploadGrantResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, '/assets', projectId),
      { method: 'POST', accessToken, body: PcCreateAssetInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcUploadGrantResponseSchema);
  }

  /** POST /api/project-context/{id}/assets/{assetId}/uploads — grants one replacement version upload. */
  async createProjectContextUpload(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    input: PcCreateUploadInput,
  ): Promise<PcUploadGrantResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/uploads`, projectId),
      { method: 'POST', accessToken, body: PcCreateUploadInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcUploadGrantResponseSchema);
  }

  /** POST .../uploads/{uploadId}/complete — hands the finished PUT to admin for verification/publish. */
  async completeProjectContextUpload(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    uploadId: string,
  ): Promise<PcCompleteUploadResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/uploads/${encodeURIComponent(uploadId)}/complete`, projectId),
      { method: 'POST', accessToken, body: {} },
    );
    return this.readSuccessResponse(response, PcCompleteUploadResponseSchema);
  }

  /** GET /api/project-context/{id}/assets/{assetId} — authoritative asset detail.
   * POO-450 U3 (POL-403): `options.includeEditLease` rides the optional query
   * parameter that flips the admin to the `editLease`-augmented asset shape.
   * Without it the request carries NO such parameter and the frozen old shape
   * is untouched (PEL-08): the response schema is strict and accepts both
   * (the key is absent on an old admin, present-or-null on a new one). */
  async getProjectContextAsset(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    options?: { includeEditLease?: boolean },
  ): Promise<PcMutationResponse> {
    const leaseQuery = options?.includeEditLease ? AdminClient.projectContextQuery({ includeEditLease: 'true' }) : '';
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}${leaseQuery}`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcMutationResponseSchema);
  }

  /* POO-450 U3 (POL-403): the asset edit lease ("正在编辑" marker) commands.
   * All three declare the device identity headers (POO-314 pair) so the
   * admin's audit can name the device that holds / renewed / released the
   * marker; the identity itself never rides the wire DTO. Responses parse
   * through the GENERATED contract schemas — a 409 refusal surfaces as an
   * AdminError whose `details.editLease` carries the valid holder. */

  /** POST /api/project-context/{id}/assets/{assetId}/edit-lease — acquire the
   * marker (same member on another device transfers + renews it). */
  async acquireProjectContextEditLease(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
  ): Promise<PcEditLeaseResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/edit-lease`, projectId),
      { method: 'POST', accessToken, body: {}, headers: buildAdminDeviceIdentityHeaders() },
    );
    return this.readSuccessResponse(response, PcEditLeaseResponseSchema);
  }

  /** POST /api/project-context/{id}/assets/{assetId}/edit-lease/renew — extend
   * the marker (an expired-or-missing one is re-acquired by the admin). */
  async renewProjectContextEditLease(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
  ): Promise<PcEditLeaseResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/edit-lease/renew`, projectId),
      { method: 'POST', accessToken, body: {}, headers: buildAdminDeviceIdentityHeaders() },
    );
    return this.readSuccessResponse(response, PcEditLeaseResponseSchema);
  }

  /** DELETE /api/project-context/{id}/assets/{assetId}/edit-lease — release the
   * marker; idempotent (`released: false` when nothing of ours was held). */
  async releaseProjectContextEditLease(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
  ): Promise<PcEditLeaseReleaseResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/edit-lease`, projectId),
      { method: 'DELETE', accessToken, body: {}, headers: buildAdminDeviceIdentityHeaders() },
    );
    return this.readSuccessResponse(response, PcEditLeaseReleaseResponseSchema);
  }

  /** PATCH /api/project-context/{id}/assets/{assetId} — revision-guarded metadata mutation. */
  async updateProjectContextAsset(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    input: PcUpdateAssetInput,
  ): Promise<PcMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}`, projectId),
      { method: 'PATCH', accessToken, body: PcUpdateAssetInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcMutationResponseSchema);
  }

  /** POST /api/project-context/{id}/assets/{assetId}/confirm — version-bound confirmation write.
   * 2026-11-12 production fix: the client used to POST `/confirmed` while the
   * admin App Router route only exists at `…/confirm` (dir `confirm/route.ts`),
   * so every confirmation toggle 404'd. The admin route path is the authority. */
  async setProjectContextConfirmed(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    input: PcSetConfirmedInput,
  ): Promise<PcMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/confirm`, projectId),
      { method: 'POST', accessToken, body: PcSetConfirmedInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcMutationResponseSchema);
  }

  /** POST /api/project-context/{id}/assets/{assetId}/pin — pin toggle.
   * 2026-11-12 production fix: the client used to POST `/pinned` while the
   * admin App Router route only exists at `…/pin` (dir `pin/route.ts`), so
   * every pin/unpin from the project file surface 404'd and the Pin tab
   * stayed permanently empty. The admin route path is the authority. */
  async setProjectContextPinned(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    input: PcSetPinnedInput,
  ): Promise<PcMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/pin`, projectId),
      { method: 'POST', accessToken, body: PcSetPinnedInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcMutationResponseSchema);
  }

  /** DELETE /api/project-context/{id}/assets/{assetId} — revision-guarded trash write. */
  async trashProjectContextAsset(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    expectedRevision: number,
  ): Promise<PcMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}`, projectId),
      { method: 'DELETE', accessToken, body: { expectedRevision } },
    );
    return this.readSuccessResponse(response, PcMutationResponseSchema);
  }

  /** POST /api/project-context/{id}/assets/{assetId}/restore — revision-guarded untrash. */
  async restoreProjectContextAsset(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    input: PcRestoreInput,
  ): Promise<PcMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/restore`, projectId),
      { method: 'POST', accessToken, body: PcRestoreInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcMutationResponseSchema);
  }

  /** GET /api/project-context/{id}/assets/{assetId}/download?version= — short-lived attachment grant. */
  async getProjectContextDownload(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    version?: number,
  ): Promise<PcDownloadResponse> {
    const suffix = AdminClient.projectContextQuery({ version });
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/download${suffix}`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcDownloadResponseSchema);
  }

  /** GET /api/project-context/{id}/assets/{assetId}/read?version=&offset= — bounded text body.
   * POO-261 r1: `offset` present flips the admin to the paged response shape
   * (`PcReadPageResponseSchema`), so the parse goes through the protocol
   * compat union; without it the frozen legacy parse applies verbatim. */
  async getProjectContextRead(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    version?: number,
    offset?: number,
  ): Promise<PcReadResponse | PcReadPageResponse> {
    const suffix = AdminClient.projectContextQuery({ version, offset });
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/read${suffix}`, projectId),
      { method: 'GET', accessToken },
    );
    if (offset !== undefined) {
      return this.readSuccessResponse(response, PcReadResponseCompatSchema);
    }
    return this.readSuccessResponse(response, PcReadResponseSchema);
  }

  /** GET /api/project-context/{id}/assets/{assetId}/preview?version= — short-lived HTML preview grant. */
  async getProjectContextPreview(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
    version?: number,
  ): Promise<PcPreviewResponse> {
    const suffix = AdminClient.projectContextQuery({ version });
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/preview${suffix}`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcPreviewResponseSchema);
  }

  /** GET /api/project-context/{id}/search — semantic hits; `degraded` must reach the renderer verbatim.
   * POO-261 r1: `scope` present flips the admin to the scoped response shape
   * (`PcScopedSearchResponseSchema`), so the parse goes through the protocol
   * compat union; without it the frozen legacy tag-bearing parse applies
   * verbatim. */
  async searchProjectContextAssets(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    query: { q: string; tag?: string; scope?: string; limit?: number },
  ): Promise<PcSearchResponse | PcScopedSearchResponse> {
    const suffix = AdminClient.projectContextQuery({
      q: query.q,
      tag: query.tag,
      scope: query.scope,
      limit: query.limit,
    });
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/search${suffix}`, projectId),
      { method: 'GET', accessToken },
    );
    if (query.scope !== undefined) {
      return this.readSuccessResponse(response, PcSearchResponseCompatSchema);
    }
    return this.readSuccessResponse(response, PcSearchResponseSchema);
  }

  /** POST /api/project-context/{id}/rebuild — schedules the index rebuild job. */
  async rebuildProjectContext(accessToken: string, productSpaceId: string, projectId: string): Promise<PcRebuildResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, '/rebuild', projectId),
      { method: 'POST', accessToken, body: {} },
    );
    return this.readSuccessResponse(response, PcRebuildResponseSchema);
  }

  // --- POO-261 r1 (poo261-contract-r1): fact sources, entry family, facts
  // page and digest. Same contract discipline as the surface above: every
  // request body is parsed through the GENERATED input schema before it
  // leaves, every response is validated against the GENERATED response
  // schema — an off-contract body fails closed. ---------------------------

  /** GET /api/project-context/{id}/assets/{assetId}/versions — version history, newest first. */
  async getProjectContextAssetVersions(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    assetId: string,
  ): Promise<PcAssetVersionsResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/assets/${encodeURIComponent(assetId)}/versions`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcAssetVersionsResponseSchema);
  }

  /** GET /api/project-context/{id}/facts — the unified facts page; undefined query values are not encoded. */
  async listProjectContextFacts(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    query: {
      view?: string;
      kind?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<PcFactsResponse> {
    const suffix = AdminClient.projectContextQuery({
      view: query.view,
      kind: query.kind,
      q: query.q,
      limit: query.limit,
      cursor: query.cursor,
    });
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/facts${suffix}`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcFactsResponseSchema);
  }

  /** GET /api/project-context/{id}/digest — cached project digest (`ready=false` while organizing). */
  async getProjectContextDigest(accessToken: string, productSpaceId: string, projectId: string): Promise<PcDigestResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, '/digest', projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcDigestResponseSchema);
  }

  /** POST /api/project-context/{id}/entries — create a fact entry (201 with the full entry). */
  async createProjectContextEntry(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    input: PcCreateEntryInput,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, '/entries', projectId),
      { method: 'POST', accessToken, body: PcCreateEntryInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** GET /api/project-context/{id}/entries/{entryId} — the full entry. */
  async getProjectContextEntry(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** PATCH /api/project-context/{id}/entries/{entryId} — whole-replacement edit with CAS. */
  async updateProjectContextEntry(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
    input: PcUpdateEntryInput,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}`, projectId),
      { method: 'PATCH', accessToken, body: PcUpdateEntryInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** DELETE /api/project-context/{id}/entries/{entryId} — move to the trash (CAS; 30-day retention). */
  async deleteProjectContextEntry(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
    input: PcDeleteEntryInput,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}`, projectId),
      { method: 'DELETE', accessToken, body: PcDeleteEntryInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** GET /api/project-context/{id}/entries/{entryId}/versions — history rows, newest first. */
  async listProjectContextEntryVersions(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
  ): Promise<PcEntryVersionsResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}/versions`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcEntryVersionsResponseSchema);
  }

  /** GET /api/project-context/{id}/entries/{entryId}/versions/{version} — one history row with the full body. */
  async getProjectContextEntryVersion(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
    version: number,
  ): Promise<PcEntryVersionResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}/versions/${encodeURIComponent(String(version))}`, projectId),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PcEntryVersionResponseSchema);
  }

  /** POST /api/project-context/{id}/entries/{entryId}/restore-version — bring an old version back as a NEW restore row. */
  async restoreProjectContextEntryVersion(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
    input: PcRestoreEntryVersionInput,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}/restore-version`, projectId),
      { method: 'POST', accessToken, body: PcRestoreEntryVersionInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** POST /api/project-context/{id}/entries/{entryId}/archive — archived entries are read-only. */
  async archiveProjectContextEntry(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
    input: PcEntryRevisionInput,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}/archive`, projectId),
      { method: 'POST', accessToken, body: PcEntryRevisionInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** POST /api/project-context/{id}/entries/{entryId}/unarchive. */
  async unarchiveProjectContextEntry(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
    input: PcEntryRevisionInput,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}/unarchive`, projectId),
      { method: 'POST', accessToken, body: PcEntryRevisionInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** POST /api/project-context/{id}/entries/{entryId}/restore — out of the trash (`pc_trash_expired` past retention). */
  async restoreProjectContextEntry(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    entryId: string,
    input: PcEntryRevisionInput,
  ): Promise<PcEntryMutationResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, `/entries/${encodeURIComponent(entryId)}/restore`, projectId),
      { method: 'POST', accessToken, body: PcEntryRevisionInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcEntryMutationResponseSchema);
  }

  /** POST /api/project-context/{id}/entries/related — save-time related-entries precheck (≤5 hits). */
  async listRelatedProjectContextEntries(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    input: PcRelatedEntriesRequest,
  ): Promise<PcRelatedEntriesResponse> {
    const response = await this.request<unknown>(
      this.projectContextPath(productSpaceId, '/entries/related', projectId),
      { method: 'POST', accessToken, body: PcRelatedEntriesRequestSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PcRelatedEntriesResponseSchema);
  }

  // -------------------------------------------------------------------------
  // Client enterprise surface (POO-196 追加轮, adjudication D-A/D-B/D-C) — the
  // narrow Bearer paths that let the desktop create a project (enterprise
  // space) and manage targeted invitations. The idempotency key rides the
  // REQUIRED `Idempotency-Key` header for create (never the body — the
  // contract command schema is strict), and inside the command for
  // invitations, exactly as the generated contract declares. Every response
  // is validated against the generated contract schema; the stable error
  // codes survive into AdminError.errorCode via the ADMIN_ERROR_CODES
  // registration above.
  // -------------------------------------------------------------------------

  private static clientEnterpriseQuery(
    params: Record<string, string | number | undefined>,
  ): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const encoded = search.toString();
    return encoded ? `?${encoded}` : '';
  }

  private clientEnterpriseSpacePath(productSpaceId: string, suffix: string): string {
    return `/api/client/product-spaces/${encodeURIComponent(productSpaceId)}${suffix}`;
  }

  /** POO-487/IDNC-02 r4 negotiation branch: whether the raw response body
   * announces the negotiated envelope via the `contractVersion` key. The
   * legacy schema is STRICT (it rejects the version key) and the R4 envelope
   * requires the literal, so a body either parses through R4 or through the
   * frozen legacy shape — this is the ONLY discriminator, and a response that
   * carries a WRONG version value fails the R4 parse closed (SERVER_ERROR),
   * never silently downgrades to legacy. */
  private static respondsWithContractVersion(data: unknown): boolean {
    if (!data || typeof data !== 'object') return false;
    return 'contractVersion' in (data as Record<string, unknown>);
  }

  /** POO-487 poo205 r4 (spec: integration/poo205-r4-spec.md): the
   * `contractVersion` VALUE a raw response body announces, or undefined when
   * it carries no such key. poo205's frozen legacy bodies DO announce a
   * version (the r1 literal), so — unlike `respondsWithContractVersion` above
   * — the negotiated-vs-legacy discriminator for the organization roster
   * reads is the VALUE, not key presence. */
  private static announcedProjectContractVersion(data: unknown): unknown {
    if (!data || typeof data !== 'object') return undefined;
    return (data as Record<string, unknown>)['contractVersion'];
  }

  /** The parse branch shared by the two negotiated poo205 organization
   * roster reads: an announced R4 literal parses through the R4 envelope; the
   * frozen r1 literal (what an OLD admin answers when it ignores the
   * negotiation parameter) falls back to the strict legacy schema. The two
   * schemas are mutually exclusive (both are `.strict()` with disjoint
   * version literals), so any OTHER announced value — a missing key included
   * — fails the legacy parse closed (SERVER_ERROR): an unknown version is a
   * contract breach, never a silent downgrade to legacy. */
  private readOrganizationRosterResponse<R4Response, LegacyResponse>(
    response: unknown,
    r4Schema: ZodType<R4Response>,
    legacySchema: ZodType<LegacyResponse>,
  ): R4Response | LegacyResponse {
    if (AdminClient.announcedProjectContractVersion(response) === CLIENT_ENTERPRISE_CONTRACT_VERSION_R4) {
      return this.readSuccessResponse(response, r4Schema);
    }
    return this.readSuccessResponse(response, legacySchema);
  }

  // -------------------------------------------------------------------------
  // Projects & my-apps (POO-205) — the organization-scoped project control
  // plane and the per-space member app surface. Creating a project is a
  // LIGHTWEIGHT operation (no payer, no payment responsibility): billing
  // stays on the organization. Project members must already be organization
  // members; the client never invites outside the organization. All bodies
  // are validated against the client-held poo205-contract-r1 — an
  // off-contract response fails closed. prj_*/myapps_* error codes survive
  // into AdminError.errorCode via the ADMIN_ERROR_CODES registration.
  // -------------------------------------------------------------------------

  private organizationProjectsPath(organizationEnterpriseId: string, suffix = ''): string {
    return `/api/client/organizations/${encodeURIComponent(organizationEnterpriseId)}${suffix}`;
  }

  /**
   * POL-379 (poo205-contract-r3 negotiation): the enterprise project routes
   * take an optional `contract` argument. `'r3'` appends the frozen
   * negotiation query parameter to the request; the trusted process passes it
   * for every committed-organization call. An OLD backend ignores the
   * parameter and answers the frozen r1 shape — the negotiated response
   * unions below parse BOTH, so the caller reads the summary's
   * `fileEditPolicy` key (present = r3; absent = unknown / old backend) and
   * degrades per POL-379 rule 20.
   */

  /** GET /api/client/organizations/{orgId}/projects — projects the caller can see. */
  async listProjects(
    accessToken: string,
    organizationEnterpriseId: string,
    contract?: 'r1' | 'r3' | 'r4' | 'r5',
  ): Promise<ListProjectsResponseNegotiated | ListProjectsResponseR4Negotiated | ListProjectsResponseR5Negotiated> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, '/projects')}${contractQuerySuffix(contract)}`,
      { method: 'GET', accessToken },
    );
    // POO-624: an 'r5' request parses the r5-first union — an r5-aware
    // backend answers ListProjectsResponseR5 (the `members` preview on every
    // enterprise row, r4's archivedAt inherited). The r5 literal is unknown
    // to any OLDER backend — including an r4-aware one — which answers the
    // FROZEN r1 body for it (缺 fileEditPolicy/archivedAt/members); that
    // body falls through the union via the r1 branch, and the trusted pm
    // service re-reads with 'r4' (补读兜底，客户端不依赖后台发布顺序).
    if (contract === 'r5') {
      return this.readSuccessResponse(response, ListProjectsResponseR5NegotiatedSchema);
    }
    // POO-537: an 'r4' request parses the r4-first union — an r4-aware
    // backend answers ListProjectsResponseR4 (archivedAt on every row,
    // null = unarchived); an old backend's frozen r1/r3 body falls through
    // the union unchanged (无键即未归档).
    if (contract === 'r4') {
      return this.readSuccessResponse(response, ListProjectsResponseR4NegotiatedSchema);
    }
    return this.readSuccessResponse(response, ListProjectsResponseNegotiatedSchema);
  }

  /** GET /api/client/organizations/{orgId}/projects?archived=true — POO-537
   * (POL-397): the caller's ARCHIVED projects. On an r4-aware backend the
   * query answers ListProjectsResponseR4 (every row carries a non-null
   * archivedAt, newest archive first); an old backend ignores the unknown
   * query and answers the frozen list — the r4-negotiated union keeps the
   * answer honest, and the CALLER reads the contractVersion literal as the
   * C-02 capability verdict (r4 = archive slice served). */
  async listArchivedProjects(accessToken: string, organizationEnterpriseId: string): Promise<ListProjectsResponseR4Negotiated> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, '/projects')}?archived=true&clientProjectContract=${PROJECT_CONTRACT_R4_QUERY_VALUE}`,
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, ListProjectsResponseR4NegotiatedSchema);
  }

  /** POST /api/client/organizations/{orgId}/projects/{projectId}/archive —
   * POO-537. No request body; the backend stamps archivedAt. Idempotent: a
   * replay answers 「already this state」 with the ORIGINAL stamp (never a
   * moved one — spec D10/A-14). 403 prj_forbidden (a member) and the
   * non-enumerable 404 ride the existing prj_* error mapping — the slice
   * adds NO new error codes. */
  async archiveProject(accessToken: string, organizationEnterpriseId: string, projectId: string): Promise<ProjectMutationResponseR4Negotiated> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, `/projects/${encodeURIComponent(projectId)}/archive`)}`,
      { method: 'POST', accessToken },
    );
    return this.readSuccessResponse(response, ProjectMutationResponseR4NegotiatedSchema);
  }

  /** POST .../projects/{projectId}/restore — POO-537 「恢复」. Same shape and
   * idempotency contract as archive above. */
  async restoreProject(accessToken: string, organizationEnterpriseId: string, projectId: string): Promise<ProjectMutationResponseR4Negotiated> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, `/projects/${encodeURIComponent(projectId)}/restore`)}`,
      { method: 'POST', accessToken },
    );
    return this.readSuccessResponse(response, ProjectMutationResponseR4NegotiatedSchema);
  }

  /** POST /api/client/organizations/{orgId}/projects — lightweight create. */
  async createProject(
    accessToken: string,
    organizationEnterpriseId: string,
    input: CreateProjectInput,
    contract?: 'r1' | 'r3',
  ): Promise<ProjectMutationResponseNegotiated> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, '/projects')}${contractQuerySuffix(contract)}`,
      { method: 'POST', accessToken, body: CreateProjectInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, ProjectMutationResponseNegotiatedSchema);
  }

  /** PATCH /api/client/organizations/{orgId}/projects/{projectId} — rename/purpose/instructions/fileEditPolicy. */
  async updateProject(
    accessToken: string,
    organizationEnterpriseId: string,
    projectId: string,
    input: UpdateProjectInputR3,
    contract?: 'r1' | 'r3',
  ): Promise<ProjectMutationResponseNegotiated> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, `/projects/${encodeURIComponent(projectId)}`)}${contractQuerySuffix(contract)}`,
      { method: 'PATCH', accessToken, body: UpdateProjectInputR3Schema.parse(input) },
    );
    return this.readSuccessResponse(response, ProjectMutationResponseNegotiatedSchema);
  }

  // -------------------------------------------------------------------------
  // Personal projects (POL-309, poo205-contract-r2) — the account-owned
  // surface under /api/client/product-spaces/{spaceId}/projects. The caller
  // passes its OWN personal space id; the server re-derives ownership from
  // the bearer token, so an id that is not the caller's personal space (or
  // any enterprise space id) answers prj_not_found. The family takes no
  // query parameters: the support probe (POL-309 C7) keys on "2xx AND the
  // body parses as r2", so responses are parsed with the strict personal
  // schemas — an old admin answers 404 and a non-r2 body fails closed as
  // SERVER_ERROR; neither is ever mistaken for an empty list.
  // -------------------------------------------------------------------------

  /** GET /api/client/product-spaces/{spaceId}/projects — 当前账号在自己的个人空间里所有的项目。
   * 只有 2xx 且能按 ListPersonalProjectsResponseSchema 解析才算「后台支持个人项目」；
   * 任何非 2xx、解析失败，都不是空列表。 */
  async listPersonalProjects(accessToken: string, productSpaceId: string): Promise<ListPersonalProjectsResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, '/projects'),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, ListPersonalProjectsResponseSchema);
  }

  /** GET /api/client/product-spaces/{spaceId}/projects?archived=true — POO-537
   * personal branch of the archived read (r4 协商; same capability-verdict
   * contractVersion rule as the organization variant above). */
  async listArchivedPersonalProjects(accessToken: string, productSpaceId: string): Promise<ListPersonalProjectsResponseR4Negotiated> {
    const response = await this.request<unknown>(
      `${this.clientEnterpriseSpacePath(productSpaceId, '/projects')}?archived=true`,
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, ListPersonalProjectsResponseR4NegotiatedSchema);
  }

  /** POST /api/client/product-spaces/{spaceId}/projects/{projectId}/archive —
   * POO-537 personal archive (the account IS the owner; C10). */
  async archivePersonalProject(accessToken: string, productSpaceId: string, projectId: string): Promise<PersonalProjectMutationResponseR4Negotiated> {
    const response = await this.request<unknown>(
      `${this.clientEnterpriseSpacePath(productSpaceId, `/projects/${encodeURIComponent(projectId)}/archive`)}`,
      { method: 'POST', accessToken },
    );
    return this.readSuccessResponse(response, PersonalProjectMutationResponseR4NegotiatedSchema);
  }

  /** POST .../projects/{projectId}/restore — POO-537 personal restore. */
  async restorePersonalProject(accessToken: string, productSpaceId: string, projectId: string): Promise<PersonalProjectMutationResponseR4Negotiated> {
    const response = await this.request<unknown>(
      `${this.clientEnterpriseSpacePath(productSpaceId, `/projects/${encodeURIComponent(projectId)}/restore`)}`,
      { method: 'POST', accessToken },
    );
    return this.readSuccessResponse(response, PersonalProjectMutationResponseR4NegotiatedSchema);
  }

  /** POST /api/client/product-spaces/{spaceId}/projects — 创建个人项目，201。
   * 同名答 AdminError.errorCode = 'prj_name_conflict'（409），原样透传。 */
  async createPersonalProject(
    accessToken: string,
    productSpaceId: string,
    input: CreateProjectInput,
  ): Promise<PersonalProjectMutationResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, '/projects'),
      { method: 'POST', accessToken, body: CreateProjectInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PersonalProjectMutationResponseSchema);
  }

  /** GET /api/client/product-spaces/{spaceId}/projects/{projectId} — 权威详情；
   * 不属于该账号或不存在答 prj_not_found。 */
  async getPersonalProject(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
  ): Promise<PersonalProjectMutationResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/projects/${encodeURIComponent(projectId)}`),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, PersonalProjectMutationResponseSchema);
  }

  /** PATCH /api/client/product-spaces/{spaceId}/projects/{projectId} — 名称/用途/指令，PATCH 语义同企业。 */
  async updatePersonalProject(
    accessToken: string,
    productSpaceId: string,
    projectId: string,
    input: UpdateProjectInput,
  ): Promise<PersonalProjectMutationResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/projects/${encodeURIComponent(projectId)}`),
      { method: 'PATCH', accessToken, body: UpdateProjectInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, PersonalProjectMutationResponseSchema);
  }

  /** GET /api/client/organizations/{orgId}/projects/{projectId}/members
   * ?clientEnterpriseContract=poo196-client-enterprise-r4 — POO-487/POO-205
   * r4: the request ALWAYS negotiates the r4 identity projection (displayName
   * = the organization space's name, avatarUrl carried for real). An OLD
   * admin ignores the parameter and answers the frozen r1 shape; the parse
   * branches on the announced `contractVersion` VALUE (see
   * readOrganizationRosterResponse) — r4 → the R4 envelope, r1 → the legacy
   * schema, any other version fails closed (SERVER_ERROR), never a silent
   * downgrade. */
  async listProjectMembers(
    accessToken: string,
    organizationEnterpriseId: string,
    projectId: string,
  ): Promise<ListProjectMembersResponse | ListProjectMembersResponseR4> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, `/projects/${encodeURIComponent(projectId)}/members`)}${AdminClient.clientEnterpriseQuery({ [CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER]: CLIENT_ENTERPRISE_CONTRACT_VERSION_R4 })}`,
      { method: 'GET', accessToken },
    );
    return this.readOrganizationRosterResponse(response, ListProjectMembersResponseR4Schema, ListProjectMembersResponseSchema);
  }

  /** POST .../members — bulk add; every account must already belong to the organization. */
  async addProjectMembers(
    accessToken: string,
    organizationEnterpriseId: string,
    projectId: string,
    input: AddProjectMembersInput,
  ): Promise<ListProjectMembersResponse> {
    const response = await this.request<unknown>(
      this.organizationProjectsPath(organizationEnterpriseId, `/projects/${encodeURIComponent(projectId)}/members`),
      { method: 'POST', accessToken, body: AddProjectMembersInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, ListProjectMembersResponseSchema);
  }

  /** PATCH .../members/{accountId} — change a member's project role. */
  async updateProjectMember(
    accessToken: string,
    organizationEnterpriseId: string,
    projectId: string,
    accountId: string,
    input: UpdateProjectMemberInput,
  ): Promise<UpdateProjectMemberResponse> {
    const response = await this.request<unknown>(
      this.organizationProjectsPath(organizationEnterpriseId, `/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(accountId)}`),
      { method: 'PATCH', accessToken, body: UpdateProjectMemberInputSchema.parse(input) },
    );
    return this.readSuccessResponse(response, UpdateProjectMemberResponseSchema);
  }

  /** DELETE .../members/{accountId} — remove from the project (organization
   * membership untouched). The wire answers the FRESH roster (A1/C10): the
   * renderer replaces its state from this response instead of re-reading. */
  async removeProjectMember(
    accessToken: string,
    organizationEnterpriseId: string,
    projectId: string,
    accountId: string,
  ): Promise<RemoveProjectMemberResponse> {
    const response = await this.request<unknown>(
      this.organizationProjectsPath(organizationEnterpriseId, `/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(accountId)}`),
      { method: 'DELETE', accessToken },
    );
    return this.readSuccessResponse(response, RemoveProjectMemberResponseSchema);
  }

  /** GET /api/client/organizations/{orgId}/colleagues
   * ?clientEnterpriseContract=poo196-client-enterprise-r4 — the ONLY roster a
   * project may pick members from (organization membership is admin-console
   * managed; the client never invites outside the organization). Same r4
   * negotiation and explicit value-branched parse (R4 envelope / frozen r1
   * legacy / unknown version fails closed) as `listProjectMembers` above. */
  async listOrganizationColleagues(
    accessToken: string,
    organizationEnterpriseId: string,
  ): Promise<ListOrganizationColleaguesResponse | ListOrganizationColleaguesResponseR4> {
    const response = await this.request<unknown>(
      `${this.organizationProjectsPath(organizationEnterpriseId, '/colleagues')}${AdminClient.clientEnterpriseQuery({ [CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER]: CLIENT_ENTERPRISE_CONTRACT_VERSION_R4 })}`,
      { method: 'GET', accessToken },
    );
    return this.readOrganizationRosterResponse(response, ListOrganizationColleaguesResponseR4Schema, ListOrganizationColleaguesResponseSchema);
  }

  /** GET /api/client/migrations/poo-205/mapping — old project-space → upgraded
   * organization + project mapping, used by the client's local session rebind. */
  async getProjectMigrationMapping(accessToken: string): Promise<ProjectMigrationMappingResponse> {
    const response = await this.request<unknown>(
      '/api/client/migrations/poo-205/mapping',
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, ProjectMigrationMappingResponseSchema);
  }

  /** GET /api/client/product-spaces/{spaceId}/my-apps — the caller's own apps in this space. */
  async listMyApps(accessToken: string, productSpaceId: string): Promise<ListMyAppsResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, '/my-apps'),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, ListMyAppsResponseSchema);
  }

  /** POST /api/client/product-spaces/{spaceId}/my-apps — upload a static bundle
   * as a member-private app (visibility `member`). Publishing is a separate call.
   * POO-205 A3b: the answer carries the HTTP status beside the parsed body —
   * 201 = a NEW app row, 200 = a NEW VERSION of the row addressed by the
   * request's `sourceKey`. The status is observed through `onResponse` (a pure
   * side channel) rather than the streaming `readResponse` option, which drops
   * nested error codes on >=400 and would erase myapps_* distinctions. */
  async createMyApp(accessToken: string, productSpaceId: string, input: CreateMyAppInput): Promise<MyAppCreateOutcome> {
    let status = 0;
    const data = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, '/my-apps'),
      {
        method: 'POST',
        accessToken,
        body: CreateMyAppInputSchema.parse(input),
        onResponse: (response) => { status = response.status; },
      },
    );
    return { status, response: this.readSuccessResponse(data, MyAppMutationResponseSchema) };
  }

  /** DELETE .../my-apps/{appId} — remove the member app row (POO-205 A3b).
   * A published app is withdrawn in the same transaction; the shared catalog
   * entry disappears for every member. */
  async deleteMyApp(accessToken: string, productSpaceId: string, appId: string): Promise<DeleteMyAppResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/my-apps/${encodeURIComponent(appId)}`),
      { method: 'DELETE', accessToken },
    );
    return this.readSuccessResponse(response, DeleteMyAppResponseSchema);
  }

  /** POST .../my-apps/{appId}/publish — member → space. Enterprise spaces only. */
  async publishMyApp(accessToken: string, productSpaceId: string, appId: string): Promise<PublishMyAppResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/my-apps/${encodeURIComponent(appId)}/publish`),
      { method: 'POST', accessToken, body: {} },
    );
    return this.readSuccessResponse(response, PublishMyAppResponseSchema);
  }

  /** POST .../my-apps/{appId}/withdraw — space → member; member side keeps a tombstone. */
  async withdrawMyApp(accessToken: string, productSpaceId: string, appId: string): Promise<WithdrawMyAppResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/my-apps/${encodeURIComponent(appId)}/withdraw`),
      { method: 'POST', accessToken, body: {} },
    );
    return this.readSuccessResponse(response, WithdrawMyAppResponseSchema);
  }

  // -------------------------------------------------------------------------
  // Project skills (POO-253) — team-collaborative skills scoped to a Project
  // plus per-account personal enablement switches (including project-level
  // overrides for space skills). Every response is validated against the
  // generated project-skills-contract and checked against the requested scope.
  // -------------------------------------------------------------------------

  /** GET /api/projects/{projectId}/skills — list project skills + caller's enablements. */
  async listProjectSkills(
    accessToken: string,
    projectId: string,
    options?: { revision?: string; etag?: string },
  ): Promise<ListProjectSkillsResponse | { notModified: true; revision: string | null }> {
    const query = new URLSearchParams();
    if (options?.revision) query.set('revision', options.revision);
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const headers: Record<string, string> = {};
    if (options?.etag) headers['If-None-Match'] = options.etag;
    let observedRevision: string | null = null;
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills${suffix}`,
      {
        method: 'GET',
        accessToken,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        allowNotModified: true,
        onResponse: (res) => {
          observedRevision = res.headers.get('x-project-skills-revision');
        },
      },
    );
    if (response === undefined) {
      return { notModified: true, revision: observedRevision };
    }
    const parsed = this.readSuccessResponse(response, ListProjectSkillsResponseSchema);
    if (parsed.projectId !== projectId) {
      throw new AdminError('Project skills response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/skills — create or import a project skill. */
  async createProjectSkill(
    accessToken: string,
    projectId: string,
    input: CreateProjectSkillInput,
  ): Promise<ProjectSkillMutationResponse> {
    const payload = CreateProjectSkillInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ProjectSkillMutationResponseSchema);
    if (parsed.skill.projectId !== projectId) {
      throw new AdminError('Created project skill response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** PATCH /api/projects/{projectId}/skills/{skillId} — update metadata and/or package files. */
  async updateProjectSkill(
    accessToken: string,
    projectId: string,
    skillId: string,
    input: UpdateProjectSkillInput,
  ): Promise<ProjectSkillMutationResponse> {
    const payload = UpdateProjectSkillInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}`,
      { method: 'PATCH', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ProjectSkillMutationResponseSchema);
    if (parsed.skill.projectId !== projectId || parsed.skill.id !== skillId) {
      throw new AdminError('Updated project skill response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** DELETE /api/projects/{projectId}/skills/{skillId} — delete a project skill (creator or owner/manager). */
  async deleteProjectSkill(
    accessToken: string,
    projectId: string,
    skillId: string,
  ): Promise<DeleteProjectSkillResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}`,
      { method: 'DELETE', accessToken },
    );
    const parsed = this.readSuccessResponse(response, DeleteProjectSkillResponseSchema);
    if (parsed.projectId !== projectId || parsed.skillId !== skillId) {
      throw new AdminError('Delete project skill response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** PUT /api/projects/{projectId}/skills/enablement — set caller's personal enablement switch. */
  async setProjectSkillEnablement(
    accessToken: string,
    projectId: string,
    input: SetProjectSkillEnablementInput,
  ): Promise<SetProjectSkillEnablementResponse> {
    const payload = SetProjectSkillEnablementInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/enablement`,
      { method: 'PUT', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, SetProjectSkillEnablementResponseSchema);
    if (
      parsed.enablement.projectId !== projectId
      || parsed.enablement.skillRefKind !== payload.skillRefKind
      || parsed.enablement.skillRefId !== payload.skillRefId
    ) {
      throw new AdminError('Project skill enablement response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** GET /api/project-skills/limits — read active admin-configured project skill package limits. */
  async getProjectSkillLimits(accessToken: string): Promise<ProjectSkillLimitsResponse> {
    const response = await this.request<unknown>('/api/project-skills/limits', {
      method: 'GET',
      accessToken,
    });
    return this.readSuccessResponse(response, ProjectSkillLimitsResponseSchema);
  }

  /** GET /api/projects/{projectId}/skills/{skillId}/export — export one project skill as a ZIP archive. */
  async exportProjectSkill(
    accessToken: string,
    projectId: string,
    skillId: string,
    options?: { etag?: string },
  ): Promise<
    | { bytes: Uint8Array; checksum: string | null; etag: string | null }
    | { notModified: true; checksum: string | null; etag: string | null }
  > {
    const headers: Record<string, string> = { Accept: 'application/zip' };
    if (options?.etag) headers['If-None-Match'] = options.etag;
    let observedChecksum: string | null = null;
    let observedEtag: string | null = null;
    const bytes = await this.request<Uint8Array | undefined>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/export`,
      {
        method: 'GET',
        accessToken,
        headers,
        allowNotModified: true,
        onResponse: (res) => {
          observedChecksum = res.headers.get('x-project-skill-checksum');
          observedEtag = res.headers.get('etag');
        },
        readResponse: async (res, signal) => {
          if (res.status === 304) return undefined;
          if (!res.ok) return this.readJson(res);
          return this.readBoundedArchiveBytes(res, signal, PROJECT_SKILL_HARD_MAX_ARCHIVE_BYTES);
        },
      },
    );
    if (bytes === undefined) {
      return { notModified: true, checksum: observedChecksum, etag: observedEtag };
    }
    return { bytes, checksum: observedChecksum, etag: observedEtag };
  }

  /** GET /api/projects/{projectId}/skills/export-all — export all skills in a project as one combined ZIP. */
  async exportAllProjectSkills(
    accessToken: string,
    projectId: string,
    options?: { revision?: string; etag?: string },
  ): Promise<
    | { bytes: Uint8Array; revision: string | null; etag: string | null }
    | { notModified: true; revision: string | null; etag: string | null }
  > {
    const query = new URLSearchParams();
    if (options?.revision) query.set('revision', options.revision);
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const headers: Record<string, string> = { Accept: 'application/zip' };
    if (options?.etag) headers['If-None-Match'] = options.etag;
    let observedRevision: string | null = null;
    let observedEtag: string | null = null;
    const bytes = await this.request<Uint8Array | undefined>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/export-all${suffix}`,
      {
        method: 'GET',
        accessToken,
        headers,
        allowNotModified: true,
        onResponse: (res) => {
          observedRevision = res.headers.get('x-project-skills-revision');
          observedEtag = res.headers.get('etag');
        },
        readResponse: async (res, signal) => {
          if (res.status === 304) return undefined;
          if (!res.ok) return this.readJson(res);
          return this.readBoundedArchiveBytes(res, signal, PROJECT_SKILL_MAX_EXPORT_ALL_UNCOMPRESSED_BYTES);
        },
      },
    );
    if (bytes === undefined) {
      return { notModified: true, revision: observedRevision, etag: observedEtag };
    }
    return { bytes, revision: observedRevision, etag: observedEtag };
  }

  /**
   * POST /api/projects/{projectId}/skills/{skillId}/versions — publish a new
   * version from the direct editor's local copy (POO-253 v2 collaborative
   * editing). `baseVersion` must equal the skill's current version.
   */
  async publishProjectSkillVersion(
    accessToken: string,
    projectId: string,
    skillId: string,
    input: PublishProjectSkillVersionInput,
  ): Promise<ProjectSkillMutationResponse> {
    const payload = PublishProjectSkillVersionInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/versions`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ProjectSkillMutationResponseSchema);
    if (parsed.skill.projectId !== projectId || parsed.skill.id !== skillId) {
      throw new AdminError('Project skill version publish response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** GET /api/projects/{projectId}/skills/{skillId}/versions — retained version history, newest → oldest. */
  async listProjectSkillVersions(
    accessToken: string,
    projectId: string,
    skillId: string,
  ): Promise<ListProjectSkillVersionsResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/versions`,
      { method: 'GET', accessToken },
    );
    const parsed = this.readSuccessResponse(response, ListProjectSkillVersionsResponseSchema);
    if (parsed.projectId !== projectId || parsed.skillId !== skillId) {
      throw new AdminError('Project skill versions response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/skills/{skillId}/versions/{version}/rollback — roll back to a retained version. */
  async rollbackProjectSkillVersion(
    accessToken: string,
    projectId: string,
    skillId: string,
    version: number,
  ): Promise<ProjectSkillMutationResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/versions/${encodeURIComponent(version)}/rollback`,
      { method: 'POST', accessToken, body: {} },
    );
    const parsed = this.readSuccessResponse(response, ProjectSkillMutationResponseSchema);
    if (parsed.skill.projectId !== projectId || parsed.skill.id !== skillId) {
      throw new AdminError('Project skill rollback response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/skills/{skillId}/proposals — submit a member change proposal. */
  async submitProjectSkillProposal(
    accessToken: string,
    projectId: string,
    skillId: string,
    input: SubmitProjectSkillProposalInput,
  ): Promise<SubmitProjectSkillProposalResponse> {
    const payload = SubmitProjectSkillProposalInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/proposals`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, SubmitProjectSkillProposalResponseSchema);
    if (parsed.proposal.projectId !== projectId || parsed.proposal.skillId !== skillId) {
      throw new AdminError('Project skill proposal response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** GET /api/projects/{projectId}/skills/proposals — reviewable pending + own proposals. */
  async listProjectSkillProposals(
    accessToken: string,
    projectId: string,
  ): Promise<ListProjectSkillProposalsResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/proposals`,
      { method: 'GET', accessToken },
    );
    const parsed = this.readSuccessResponse(response, ListProjectSkillProposalsResponseSchema);
    if (parsed.projectId !== projectId) {
      throw new AdminError('Project skill proposals response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** GET /api/projects/{projectId}/skills/proposals/{proposalId}/content — full proposal file set (base64). */
  async getProjectSkillProposalFiles(
    accessToken: string,
    projectId: string,
    proposalId: string,
  ): Promise<ProjectSkillProposalFilesResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/proposals/${encodeURIComponent(proposalId)}/content`,
      { method: 'GET', accessToken },
    );
    const parsed = this.readSuccessResponse(response, ProjectSkillProposalFilesResponseSchema);
    if (parsed.proposalId !== proposalId) {
      throw new AdminError('Project skill proposal files response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/skills/proposals/{proposalId}/decide — adopt or reject a pending proposal. */
  async decideProjectSkillProposal(
    accessToken: string,
    projectId: string,
    proposalId: string,
    input: DecideProjectSkillProposalInput,
  ): Promise<DecideProjectSkillProposalResponse> {
    const payload = DecideProjectSkillProposalInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/proposals/${encodeURIComponent(proposalId)}/decide`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, DecideProjectSkillProposalResponseSchema);
    if (parsed.proposal.id !== proposalId || parsed.proposal.projectId !== projectId) {
      throw new AdminError('Project skill proposal decision response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  // -------------------------------------------------------------------------
  // Project automations (POO-496) — 项目里的自动任务 (scheduled/triggered
  // automations scoped to a Project, with executor run-record writeback and
  // the plan-D3 run claim). Same layering as the project-skills block above:
  // every response is validated against the generated
  // project-automations-contract and checked against the requested scope.
  // -------------------------------------------------------------------------

  /** GET /api/projects/{projectId}/automations — list the project's automations with recent records. */
  async listProjectAutomations(accessToken: string, projectId: string): Promise<ListProjectAutomationsResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations`,
      { method: 'GET', accessToken },
    );
    const parsed = this.readSuccessResponse(response, ListProjectAutomationsResponseSchema);
    if (parsed.projectId !== projectId) {
      throw new AdminError('Project automations response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** GET /api/projects/{projectId}/automations/{automationId} — one automation + recent records. */
  async getProjectAutomation(
    accessToken: string,
    projectId: string,
    automationId: string,
  ): Promise<GetProjectAutomationResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations/${encodeURIComponent(automationId)}`,
      { method: 'GET', accessToken },
    );
    const parsed = this.readSuccessResponse(response, GetProjectAutomationResponseSchema);
    if (parsed.automation.projectId !== projectId || parsed.automation.id !== automationId) {
      throw new AdminError('Project automation response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/automations — create a project automation. */
  async createProjectAutomation(
    accessToken: string,
    projectId: string,
    input: CreateProjectAutomationInput,
  ): Promise<ProjectAutomationMutationResponse> {
    const payload = CreateProjectAutomationInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ProjectAutomationMutationResponseSchema);
    if (parsed.automation.projectId !== projectId) {
      throw new AdminError('Created project automation response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** PUT /api/projects/{projectId}/automations/{automationId} — update an automation (creator or project manager). */
  async updateProjectAutomation(
    accessToken: string,
    projectId: string,
    automationId: string,
    input: UpdateProjectAutomationInput,
  ): Promise<ProjectAutomationMutationResponse> {
    const payload = UpdateProjectAutomationInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations/${encodeURIComponent(automationId)}`,
      { method: 'PUT', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ProjectAutomationMutationResponseSchema);
    if (parsed.automation.projectId !== projectId || parsed.automation.id !== automationId) {
      throw new AdminError('Updated project automation response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** DELETE /api/projects/{projectId}/automations/{automationId} — delete an automation. */
  async deleteProjectAutomation(
    accessToken: string,
    projectId: string,
    automationId: string,
  ): Promise<DeleteProjectAutomationResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations/${encodeURIComponent(automationId)}`,
      { method: 'DELETE', accessToken },
    );
    const parsed = this.readSuccessResponse(response, DeleteProjectAutomationResponseSchema);
    if (parsed.projectId !== projectId || parsed.automationId !== automationId) {
      throw new AdminError('Delete project automation response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/automations/{automationId}/records — executor run-record writeback (append semantics). */
  async appendProjectAutomationRecord(
    accessToken: string,
    projectId: string,
    automationId: string,
    input: AppendAutomationRunRecordInput,
  ): Promise<AppendAutomationRunRecordResponse> {
    const payload = AppendAutomationRunRecordInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations/${encodeURIComponent(automationId)}/records`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, AppendAutomationRunRecordResponseSchema);
    if (
      parsed.automationId !== automationId
      || parsed.record.automationId !== automationId
      || parsed.automation.projectId !== projectId
    ) {
      throw new AdminError('Run record writeback response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/automations/{automationId}/claim — plan D3 run lock (device + scheduledTs). */
  async claimProjectAutomationRun(
    accessToken: string,
    projectId: string,
    automationId: string,
    input: ClaimAutomationRunInput,
  ): Promise<ClaimAutomationRunResponse> {
    const payload = ClaimAutomationRunInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations/${encodeURIComponent(automationId)}/claim`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ClaimAutomationRunResponseSchema);
    if (parsed.automationId !== automationId || parsed.scheduledTs !== payload.scheduledTs) {
      throw new AdminError('Claim response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** GET /api/projects/{projectId}/automations/{automationId}/records — full run-record view (keyset paging: limit + beforeTs). */
  async listProjectAutomationRecords(
    accessToken: string,
    projectId: string,
    automationId: string,
    query?: ListAutomationRunRecordsQuery,
  ): Promise<ListAutomationRunRecordsResponse> {
    const search = new URLSearchParams();
    if (query?.limit !== undefined) search.set('limit', String(query.limit));
    if (query?.beforeTs !== undefined) search.set('beforeTs', query.beforeTs);
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/automations/${encodeURIComponent(automationId)}/records${suffix}`,
      { method: 'GET', accessToken },
    );
    const parsed = this.readSuccessResponse(response, ListAutomationRunRecordsResponseSchema);
    if (parsed.automationId !== automationId) {
      throw new AdminError('Run records response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  // -------------------------------------------------------------------------
  // Project prompts (POO-305) — 常用提示词 (reusable prompt templates scoped
  // to a Project). Same layering as the project-skills block above: every
  // response is validated against the generated project-prompts-contract and
  // checked against the requested scope.
  // -------------------------------------------------------------------------

  /** GET /api/projects/{projectId}/prompts — list project prompts + caller flags. */
  async listProjectPrompts(
    accessToken: string,
    projectId: string,
    options?: { revision?: string; etag?: string },
  ): Promise<ListProjectPromptsResponse | { notModified: true; revision: string | null }> {
    const query = new URLSearchParams();
    if (options?.revision) query.set('revision', options.revision);
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const headers: Record<string, string> = {};
    if (options?.etag) headers['If-None-Match'] = options.etag;
    let observedRevision: string | null = null;
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/prompts${suffix}`,
      {
        method: 'GET',
        accessToken,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        allowNotModified: true,
        onResponse: (res) => {
          observedRevision = res.headers.get('x-project-prompts-revision');
        },
      },
    );
    if (response === undefined) {
      return { notModified: true, revision: observedRevision };
    }
    const parsed = this.readSuccessResponse(response, ListProjectPromptsResponseSchema);
    if (parsed.projectId !== projectId) {
      throw new AdminError('Project prompts response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/prompts — create a project prompt. */
  async createProjectPrompt(
    accessToken: string,
    projectId: string,
    input: CreateProjectPromptInput,
  ): Promise<ProjectPromptMutationResponse> {
    const payload = CreateProjectPromptInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/prompts`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ProjectPromptMutationResponseSchema);
    if (parsed.prompt.projectId !== projectId) {
      throw new AdminError('Created project prompt response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** PATCH /api/projects/{projectId}/prompts/{promptId} — update name/description/body. */
  async updateProjectPrompt(
    accessToken: string,
    projectId: string,
    promptId: string,
    input: UpdateProjectPromptInput,
  ): Promise<ProjectPromptMutationResponse> {
    const payload = UpdateProjectPromptInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/prompts/${encodeURIComponent(promptId)}`,
      { method: 'PATCH', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, ProjectPromptMutationResponseSchema);
    if (parsed.prompt.projectId !== projectId || parsed.prompt.id !== promptId) {
      throw new AdminError('Updated project prompt response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** DELETE /api/projects/{projectId}/prompts/{promptId} — delete (creator or owner/manager). */
  async deleteProjectPrompt(
    accessToken: string,
    projectId: string,
    promptId: string,
  ): Promise<DeleteProjectPromptResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/prompts/${encodeURIComponent(promptId)}`,
      { method: 'DELETE', accessToken },
    );
    const parsed = this.readSuccessResponse(response, DeleteProjectPromptResponseSchema);
    // The contract's delete answer carries only { contractVersion, deleted } —
    // no echoable projectId, so unlike the skills delete there is no scope
    // assertion to make here.
    void projectId;
    return parsed;
  }

  /** POST /api/projects/{projectId}/prompts/{promptId}/proposals — submit a member change proposal. */
  async submitProjectPromptProposal(
    accessToken: string,
    projectId: string,
    promptId: string,
    input: SubmitProjectPromptProposalInput,
  ): Promise<SubmitProjectPromptProposalResponse> {
    const payload = SubmitProjectPromptProposalInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/prompts/${encodeURIComponent(promptId)}/proposals`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, SubmitProjectPromptProposalResponseSchema);
    if (parsed.proposal.projectId !== projectId || parsed.proposal.promptId !== promptId) {
      throw new AdminError('Project prompt proposal response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** GET /api/projects/{projectId}/prompts/proposals — reviewable pending proposals. */
  async listProjectPromptProposals(
    accessToken: string,
    projectId: string,
  ): Promise<ListProjectPromptProposalsResponse> {
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/prompts/proposals`,
      { method: 'GET', accessToken },
    );
    const parsed = this.readSuccessResponse(response, ListProjectPromptProposalsResponseSchema);
    // The contract's list answer carries only { contractVersion, proposals } —
    // no echoable projectId, so the scope assertion rides on each proposal's
    // own projectId field instead (empty list asserts vacuously).
    if (parsed.proposals.some(proposal => proposal.projectId !== projectId)) {
      throw new AdminError('Project prompt proposals response failed its project scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  /** POST /api/projects/{projectId}/prompts/proposals/{proposalId}/decide — adopt or reject. */
  async decideProjectPromptProposal(
    accessToken: string,
    projectId: string,
    proposalId: string,
    input: DecideProjectPromptProposalInput,
  ): Promise<DecideProjectPromptProposalResponse> {
    const payload = DecideProjectPromptProposalInputSchema.parse(input);
    const response = await this.request<unknown>(
      `/api/projects/${encodeURIComponent(projectId)}/prompts/proposals/${encodeURIComponent(proposalId)}/decide`,
      { method: 'POST', accessToken, body: payload },
    );
    const parsed = this.readSuccessResponse(response, DecideProjectPromptProposalResponseSchema);
    if (parsed.proposal.id !== proposalId || parsed.proposal.projectId !== projectId) {
      throw new AdminError('Project prompt proposal decision response failed its scope boundary', 'SERVER_ERROR');
    }
    return parsed;
  }

  private async readBoundedArchiveBytes(
    response: Response,
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    if (!reader) {
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > maxBytes) {
        throw new AdminError('Exported archive exceeds the maximum size', 'SERVER_ERROR');
      }
      return new Uint8Array(buffer);
    }
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      if (signal.aborted) throw signal.reason;
      while (true) {
        const chunk = await reader.read();
        if (signal.aborted) throw signal.reason;
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > maxBytes) {
          throw new AdminError('Exported archive exceeds the maximum size', 'SERVER_ERROR');
        }
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    } finally {
      signal.removeEventListener('abort', cancel);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  /** POST /api/client/enterprises — creates the enterprise aggregate under the
   * caller's idempotency key; `replayed` means the SAME key + payload already
   * committed. The r3 negotiation header opts THIS client into the r3 contract
   * (POO-196 D7): optional purpose (empty string allowed) and the r3
   * fingerprint domain. Without the header the server validates the payload as
   * legacy r2 — where an empty purpose is a 400 — so the header MUST ride the
   * real transport call, never be reconstructed client-side. */
  async createEnterprise(
    accessToken: string,
    input: ClientCreateEnterpriseCommand & { idempotencyKey: string },
  ): Promise<ClientCreateEnterpriseResponse> {
    const { idempotencyKey, ...command } = input;
    const response = await this.request<unknown>('/api/client/enterprises', {
      method: 'POST',
      accessToken,
      headers: {
        'Idempotency-Key': idempotencyKey,
        'X-Polo-Client-Enterprise-Contract': CLIENT_ENTERPRISE_CONTRACT_VERSION,
      },
      body: clientCreateEnterpriseCommandSchema.parse(command),
    });
    return this.readSuccessResponse(response, clientCreateEnterpriseResponseSchema);
  }

  /** GET /api/client/enterprises?createRequestKey=… — the caller's OWN original
   * request lookup. `unknown` is not a failure and must never re-create. */
  async queryMyCreateReceipt(
    accessToken: string,
    createRequestKey: string,
  ): Promise<ClientCreateReceipt> {
    const suffix = AdminClient.clientEnterpriseQuery({ createRequestKey });
    const response = await this.request<unknown>(`/api/client/enterprises${suffix}`, {
      method: 'GET',
      accessToken,
    });
    return this.readSuccessResponse(response, clientCreateReceiptSchema);
  }

  /** GET /api/client/product-spaces/{id}/invitations — owner/manager targeted
   * invitation projection (never a token or a link). */
  async listProjectInvitations(
    accessToken: string,
    productSpaceId: string,
    query: { limit?: number; cursor?: string },
  ): Promise<ClientInvitationListResponse> {
    const boundedLimit = query.limit === undefined
      ? undefined
      : Math.min(Math.max(1, Math.floor(query.limit)), CLIENT_ENTERPRISE_PAGE_MAX_LIMIT);
    const suffix = AdminClient.clientEnterpriseQuery({
      limit: boundedLimit,
      cursor: query.cursor,
    });
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/invitations${suffix}`),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, clientInvitationListResponseSchema);
  }

  /** POST /api/client/product-spaces/{id}/invitations — one targeted invite
   * under the command's `createRequestKey`; `replayed` returns the caller's
   * own still-valid link for that same key. */
  async createProjectInvitation(
    accessToken: string,
    productSpaceId: string,
    input: ClientCreateInvitationCommand,
  ): Promise<ClientCreateInvitationResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, '/invitations'),
      { method: 'POST', accessToken, body: clientCreateInvitationCommandSchema.parse(input) },
    );
    return this.readSuccessResponse(response, clientCreateInvitationResponseSchema);
  }

  // -----------------------------------------------------------------------
  // POO-196 R3 client surface (D3–D6) — same narrow Bearer paths, same
  // response-validation discipline as the block above. The directory and
  // roster reads are page reads (server-side name search, bounded limit);
  // the colleague invitation bridge is strictly ONE colleague per request —
  // the desktop's multi-select fans out client-side, never as a batch body.
  // -----------------------------------------------------------------------

  /** GET /api/client/product-spaces/{id}/colleague-options?q&cursor&limit
   * &clientEnterpriseContract=poo196-client-enterprise-r4 — the caller's own
   * organization projected into the target project (D3). `none`/`ambiguous`
   * source states are SUCCESS bodies, never errors.
   * POO-487/IDNC-02: the request ALWAYS negotiates the r4 identity projection
   * (per-space display name + path-style avatarUrl). An OLD admin deployment
   * ignores the parameter and answers the frozen legacy shape — the parse
   * branches explicitly on the `contractVersion` key (the legacy schema is
   * STRICT: it would reject the versioned envelope, and the R4 envelope
   * rejects the legacy body), so an un-negotiated answer falls back to the
   * legacy schema and the UI keeps initials-block + personal-name behavior. */
  async listColleagueOptions(
    accessToken: string,
    productSpaceId: string,
    query: { q?: string; limit?: number; cursor?: string },
  ): Promise<ClientColleagueOptionsResponse | ClientColleagueOptionsResponseR4> {
    const boundedLimit = query.limit === undefined
      ? undefined
      : Math.min(Math.max(1, Math.floor(query.limit)), CLIENT_ENTERPRISE_PAGE_MAX_LIMIT);
    const suffix = AdminClient.clientEnterpriseQuery({
      q: query.q,
      limit: boundedLimit,
      cursor: query.cursor,
      [CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER]: CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
    });
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/colleague-options${suffix}`),
      { method: 'GET', accessToken },
    );
    if (AdminClient.respondsWithContractVersion(response)) {
      return this.readSuccessResponse(response, clientColleagueOptionsResponseR4Schema);
    }
    return this.readSuccessResponse(response, clientColleagueOptionsResponseSchema);
  }

  /** GET /api/client/product-spaces/{id}/collaboration-roster?q&cursor&limit
   * &clientEnterpriseContract=poo196-client-enterprise-r4 — the all-role
   * minimal roster (D4); the total count is the server's. Same r4 negotiation
   * and explicit legacy fallback as `listColleagueOptions` above. */
  async listCollaborationRoster(
    accessToken: string,
    productSpaceId: string,
    query: { q?: string; limit?: number; cursor?: string },
  ): Promise<ClientCollaborationRosterResponse | ClientCollaborationRosterResponseR4> {
    const boundedLimit = query.limit === undefined
      ? undefined
      : Math.min(Math.max(1, Math.floor(query.limit)), CLIENT_ENTERPRISE_PAGE_MAX_LIMIT);
    const suffix = AdminClient.clientEnterpriseQuery({
      q: query.q,
      limit: boundedLimit,
      cursor: query.cursor,
      [CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER]: CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
    });
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/collaboration-roster${suffix}`),
      { method: 'GET', accessToken },
    );
    if (AdminClient.respondsWithContractVersion(response)) {
      return this.readSuccessResponse(response, clientCollaborationRosterResponseR4Schema);
    }
    return this.readSuccessResponse(response, clientCollaborationRosterResponseSchema);
  }

  /** POST /api/client/product-spaces/{id}/colleague-invitations — the D5
   * bridge: one selected colleague, resolved server-side onto the existing
   * targeted invitation. The response union is the SAME targeted-invitation
   * outcome contract. */
  async createColleagueInvitation(
    accessToken: string,
    productSpaceId: string,
    input: ClientCreateColleagueInvitationCommand,
  ): Promise<ClientCreateColleagueInvitationResponse> {
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, '/colleague-invitations'),
      { method: 'POST', accessToken, body: clientCreateColleagueInvitationCommandSchema.parse(input) },
    );
    return this.readSuccessResponse(response, clientCreateInvitationResponseSchema);
  }

  /** GET /api/client/product-spaces/{id}/colleague-invitations?createRequestKey=…
   * — the caller's OWN recovery query for one colleague invitation; `unknown`
   * is a success state and must never re-create. */
  async queryColleagueInvitation(
    accessToken: string,
    productSpaceId: string,
    createRequestKey: string,
  ): Promise<ClientColleagueInvitationReceipt> {
    const suffix = AdminClient.clientEnterpriseQuery({ createRequestKey });
    const response = await this.request<unknown>(
      this.clientEnterpriseSpacePath(productSpaceId, `/colleague-invitations${suffix}`),
      { method: 'GET', accessToken },
    );
    return this.readSuccessResponse(response, clientColleagueInvitationReceiptSchema);
  }

  /** GET /api/me/product-spaces?clientEnterpriseContract=poo196-client-enterprise-r3
   * — the D6 negotiated list read. The default v1 `listProductSpaces` above is
   * untouched; THIS variant opts in with the contract query parameter and only
   * accepts the composed v1+R3 envelope. An admin that ignored the parameter
   * and answered plain v1 (or an envelope that fails the join) is surfaced as
   * `contract_version_unsupported` so the renderer can show the update prompt
   * instead of guessing project kinds. */
  async listProductSpacesR3(accessToken: string): Promise<PmProductSpacesListR3Response> {
    const suffix = AdminClient.clientEnterpriseQuery({
      [CLIENT_ENTERPRISE_LIST_CONTRACT_QUERY_PARAMETER]: CLIENT_ENTERPRISE_CONTRACT_VERSION,
    });
    const response = await this.request<unknown>(`/api/me/product-spaces${suffix}`, {
      method: 'GET',
      accessToken,
    });
    const parsed = PmProductSpacesListR3ResponseSchema.safeParse(response);
    if (parsed.success) return parsed.data;
    // A body that still parses as the plain v1 list means the deployment did
    // not understand the negotiation — a version problem, not corrupt data.
    const answeredPlainV1 = ListProductSpacesResponseSchema.safeParse(response).success;
    if (answeredPlainV1) {
      throw new AdminError(
        'Polo Admin does not support the negotiated client enterprise list contract',
        'contract_version_unsupported',
      );
    }
    throw new AdminError('Negotiated ProductSpace list response is invalid', 'SERVER_ERROR');
  }

  // -------------------------------------------------------------------------
  // Member circle reads (POO-70 C1) — F1-verified member-side endpoints only.
  // There is deliberately NO purchase/create-order/grant method here: the
  // client never creates circle payment orders (contract
  // me-membership-create-renewal-order is verified_not_consumed_by_client).
  // -------------------------------------------------------------------------

  /** GET /api/me/circles — "My circles" snapshots with entitlements. */
  async listMemberCircles(accessToken: string): Promise<MemberCircleListResponse> {
    const response = await this.request<unknown>('/api/me/circles', {
      method: 'GET',
      accessToken,
    });
    return parseMemberCirclesResponse(response);
  }

  /** GET /api/me/circle-memberships — memberships with payment projections. */
  async listMemberCircleMemberships(accessToken: string): Promise<MemberMembershipListResponse> {
    const response = await this.request<unknown>('/api/me/circle-memberships', {
      method: 'GET',
      accessToken,
    });
    return parseMemberMembershipsResponse(response);
  }

  /**
   * GET /api/me/circle-memberships/{membershipId} — authoritative renewal
   * preview (priceMinor may legitimately be null) plus the raw purchaseUrl.
   */
  async previewMemberCircleRenewal(
    accessToken: string,
    membershipId: string,
  ): Promise<MemberCircleRenewalPreviewPayload> {
    const response = await this.request<unknown>(
      `/api/me/circle-memberships/${encodeURIComponent(membershipId)}`,
      { method: 'GET', accessToken },
    );
    return parseMemberRenewalPreviewResponse(response);
  }

  /**
   * PATCH /api/me/circle-memberships/{membershipId} — the ONLY member write
   * on this surface: leave_now on the caller's own membership. The provider
   * filters by the authenticated actor, and the serialized body is the strict
   * single-field leave command.
   */
  async leaveMemberCircle(
    accessToken: string,
    membershipId: string,
  ): Promise<MemberCircleLeaveMembership> {
    const response = await this.request<unknown>(
      `/api/me/circle-memberships/${encodeURIComponent(membershipId)}`,
      { method: 'PATCH', accessToken, body: { ...MEMBER_CIRCLE_LEAVE_COMMAND } },
    );
    return parseMemberLeaveResponse(response);
  }

  /**
   * GET /api/me/circle-payment-orders/{orderId} — original order receipt.
   * Read-only: never triggers a payment query or order creation, and the
   * stored status is display history, not an entitlement judgment.
   */
  async getMemberCircleOriginalOrder(
    accessToken: string,
    orderId: string,
  ): Promise<OriginalCircleOrder> {
    const response = await this.request<unknown>(
      `/api/me/circle-payment-orders/${encodeURIComponent(orderId)}`,
      { method: 'GET', accessToken },
    );
    return parseMemberOriginalOrderResponse(response);
  }

  /** GET /api/circle-checkout/{orderId} — authoritative checkout/cycle read. */
  async getMemberCircleCheckoutResult(
    accessToken: string,
    orderId: string,
  ): Promise<MemberCircleCheckoutResult> {
    const response = await this.request<unknown>(
      `/api/circle-checkout/${encodeURIComponent(orderId)}`,
      { method: 'GET', accessToken },
    );
    return parseMemberCheckoutResultResponse(response);
  }

  // -------------------------------------------------------------------------
  // POO-487: self identity — /api/me/profile, /api/me/avatar,
  // /api/me/enterprise-memberships/{enterpriseId}/name. The subject is ALWAYS
  // the authenticated session; no userId ever rides the wire.
  // -------------------------------------------------------------------------

  /** GET /api/me/profile — the account's self identity projection. */
  async getMyProfile(accessToken: string): Promise<MeProfile> {
    const response = await this.request<unknown>('/api/me/profile', {
      method: 'GET',
      accessToken,
    });
    return parseMeProfileResponse(response);
  }

  /** PATCH /api/me/profile — set the personal-space display name (trim 1–64). */
  async updateMyProfile(
    accessToken: string,
    input: { displayName: string },
  ): Promise<MeProfile> {
    const response = await this.request<unknown>('/api/me/profile', {
      method: 'PATCH',
      accessToken,
      body: { displayName: input.displayName },
    });
    return parseMeProfileResponse(response);
  }

  /**
   * PUT /api/me/avatar — upload the account avatar (jpeg/png/webp ≤ 2MB;
   * the server crops/resizes). Wire shape is the deployed POL-401 route's
   * JSON envelope `{contentType, contentBase64}` (mirroring the POL-210
   * support-QR upload shape, `requireJsonContentType` guards first) — the
   * raw-octet PUT this replaced answered 415 unsupported_media_type on the
   * real server (staging E2E IDNC-02, found 2026-12-23).
   */
  async uploadMyAvatar(
    accessToken: string,
    bytes: Uint8Array,
    mime: AvatarMimeType,
  ): Promise<AvatarMutationResponse> {
    const response = await this.request<unknown>('/api/me/avatar', {
      method: 'PUT',
      accessToken,
      body: { contentType: mime, contentBase64: bytesToBase64(bytes) },
    });
    return parseAvatarMutationResponse(response);
  }

  /** DELETE /api/me/avatar — back to the initials block ({ avatarUrl: null }). */
  async deleteMyAvatar(accessToken: string): Promise<AvatarMutationResponse> {
    const response = await this.request<unknown>('/api/me/avatar', {
      method: 'DELETE',
      accessToken,
    });
    return parseAvatarMutationResponse(response);
  }

  /**
   * GET /api/avatars/{userId}?v={sha} — the avatar BYTES for a path-style
   * avatarUrl. Same-origin paths only (`isAvatarImagePath`); the bounded read
   * caps the body and the magic-byte signature fails closed on wrong-format
   * bytes. ETag/304 revalidation rides the path's ?v= sentinel — a 304 (or
   * any bodyless success) throws, callers keep their cached object URL.
   */
  async getAvatarImage(
    accessToken: string,
    path: string,
  ): Promise<{ bytes: Uint8Array; mime: string | null }> {
    if (!isAvatarImagePath(path)) {
      throw new AdminError('Avatar image path is invalid', 'VALIDATION_ERROR');
    }
    return await this.request<{ bytes: Uint8Array; mime: string | null }>(path, {
      method: 'GET',
      accessToken,
      headers: { Accept: 'image/jpeg, image/png, image/webp' },
      readResponse: async (response, signal) => {
        if (!response.ok) throw new AdminError('Avatar image request failed', 'SERVER_ERROR');
        const reader = response.body?.getReader();
        if (!reader) throw new AdminError('Avatar image response is invalid', 'SERVER_ERROR');
        const cancel = () => { void reader.cancel().catch(() => {}); };
        signal.addEventListener('abort', cancel, { once: true });
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          while (true) {
            const chunk = await reader.read();
            if (signal.aborted) throw signal.reason;
            if (chunk.done) break;
            length += chunk.value.byteLength;
            if (length > AVATAR_IMAGE_MAX_BYTES) throw new AdminError('Avatar image response is invalid', 'SERVER_ERROR');
            chunks.push(chunk.value);
          }
        } finally {
          signal.removeEventListener('abort', cancel);
          void reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        const mime = response.headers.get('content-type');
        if (!hasAvatarImageSignature(bytes, mime)) {
          throw new AdminError('Avatar image response is invalid', 'SERVER_ERROR');
        }
        return { bytes, mime };
      },
    });
  }

  /**
   * PATCH /api/me/enterprise-memberships/{enterpriseId}/name — set the
   * caller's OWN display name in one enterprise space (trim 1–64; the server
   * enforces membership). The wire answer is the NARROW renamed row
   * `{enterpriseId, name}` (as deployed, POL-401) — NOT the full MeProfile
   * projection this method's callers need, so the parse pins the narrow
   * shape and one profile refetch builds the projection. Parsing the narrow
   * answer as a MeProfile threw MeProfileInvalidResponseError on the real
   * server: the rename APPLIED but the UI reported a save failure (staging
   * E2E IDNC-03, found 2026-12-23).
   */
  async updateMyEnterpriseMembershipName(
    accessToken: string,
    enterpriseId: string,
    name: string,
  ): Promise<MeProfile> {
    const response = await this.request<unknown>(
      `/api/me/enterprise-memberships/${encodeURIComponent(enterpriseId)}/name`,
      { method: 'PATCH', accessToken, body: { name } },
    );
    parseMembershipNameMutationResponse(response);
    return await this.getMyProfile(accessToken);
  }

  /** Fixed authenticated origin/path. Metadata and bytes share one absolute
   * deadline; since POO-382 the embedded refresh's WIRE runs on the shared
   * flight's own canonical timeout — only its wait rides this deadline. */
  async getSupportConfiguration(accessToken: string): Promise<SupportConfigurationReceipt> {
    let origin: URL;
    try { origin = new URL(this.adminUrl); } catch { throw new MemberCircleInvalidResponseError(); }
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password
      || origin.pathname !== '/' || origin.search || origin.hash) throw new MemberCircleInvalidResponseError();
    const deadlineAt = Date.now() + this.requestTimeoutMs;
    let currentAccessToken = accessToken;
    const context = { method: 'GET' as const, accessToken, deadlineAt, redirect: 'manual' as const,
      onAccessTokenRefreshed: (token: string) => { currentAccessToken = token; } };
    const configuration = parseSupportConfiguration(await this.request<unknown>(SUPPORT_CONFIGURATION_PATH, {
      ...context, readResponse: this.readBoundedSupportJson,
    }));
    if (!configuration.configured) return configuration;
    const bytes = await this.request<Uint8Array>(SUPPORT_IMAGE_PATH, {
      ...context, accessToken: currentAccessToken, headers: { Accept: configuration.qrContentType },
      readResponse: async (response, signal) => {
        if (!response.ok) return this.readBoundedSupportJson(response, signal);
        if (response.headers.get('content-type') !== configuration.qrContentType
          || response.headers.get('content-sha256') !== configuration.qrSha256) throw new MemberCircleInvalidResponseError();
        const bytes = await this.readSupportBytes(response, signal);
        if (!hasSupportImageSignature(bytes, configuration.qrContentType)) throw new MemberCircleInvalidResponseError();
        const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer);
        const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        if (signal.aborted) throw signal.reason;
        if (actual !== configuration.qrSha256) throw new MemberCircleInvalidResponseError();
        return bytes;
      },
    });
    return { ...configuration, bytes };
  }

  private readBoundedSupportJson = async (response: Response, signal: AbortSignal): Promise<unknown> => {
    const bytes = await this.readSupportBytes(response, signal);
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new MemberCircleInvalidResponseError(); }
  };

  /** Bounds actual chunks, not Content-Length; abort always cancels the reader. */
  private async readSupportBytes(response: Response, signal: AbortSignal): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    if (!reader) throw new MemberCircleInvalidResponseError();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      if (signal.aborted) throw signal.reason;
      while (true) {
        const chunk = await reader.read();
        if (signal.aborted) throw signal.reason;
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > SUPPORT_MAX_IMAGE_BYTES) throw new MemberCircleInvalidResponseError();
        chunks.push(chunk.value);
      }
      if (!length) throw new MemberCircleInvalidResponseError();
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return bytes;
    } finally {
      signal.removeEventListener('abort', cancel);
      // Do not await a hostile source's cancellation promise.
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async admitNativeInstallation(accessToken: string, input: NativeInstallationAdmissionRequest): Promise<NativeInstallationAdmission> {
    return NativeInstallationAdmissionSchema.parse(await this.request<unknown>('/api/me/installation-admissions', {
      method: 'POST', accessToken, body: NativeInstallationAdmissionRequestSchema.parse(input), retryingAfterRefresh: true,
    }));
  }

  async reportNativeInstallation(accessToken: string, input: NativeInstallationReport): Promise<NativeInstallationReceipt> {
    const checked = NativeInstallationReportSchema.parse(input);
    // The trusted session owner supplies this immutable token snapshot. Never
    // refresh through a mutable credential manager after an account switch.
    return NativeInstallationReceiptSchema.parse(await this.request<unknown>(`/api/me/devices/${checked.deviceId}/installations`, {
      method: 'POST', accessToken, body: checked, retryingAfterRefresh: true,
    }));
  }

  /**
   * POO-223: single choke point for every admin request. The inner method does
   * the work (including the 401→refresh→retry recursion, which calls the inner
   * method directly so a retried request is observed once, not twice); this
   * wrapper only observes the final failure for the diagnostic log.
   *
   * POO-224: the same boundary mints the trace id, so "one logical request"
   * means one `x-polo-trace-id` — the retry after a token refresh carries the
   * original one, while the `/api/auth/refresh` call itself is a separate
   * request through this wrapper and gets its own.
   */
  private async request<T>(path: string, options: AdminRequestOptions): Promise<T> {
    const startedAt = Date.now();
    const traceId = newAdminTraceId();
    const tracedOptions: AdminRequestOptions = { ...options, traceId };
    try {
      if (this.retryBudgetMs === undefined) {
        return await this.requestInner<T>(path, tracedOptions);
      }
      return await this.requestWithRetry<T>(path, tracedOptions, startedAt, this.retryBudgetMs);
    } catch (error) {
      // With the retry wrapper active it owns the observations (one per
      // failed attempt); without it, keep the single final observation.
      if (this.retryBudgetMs === undefined) {
        this.observeRequestFailure(error, tracedOptions.method, path, startedAt, traceId);
      }
      throw error;
    }
  }

  /**
   * POO-382: the opt-in retry loop (`retryBudgetMs`). The returned promise
   * stays PENDING across attempts — intermediate failures never reject to the
   * caller — every failed attempt is observed for the diagnostic log, and all
   * attempts reuse the trace id of the logical request.
   *
   * Budget: `deadline_total = options.deadlineAt ?? start + budget` with
   * `budget = min(retryBudgetMs, requestTimeoutMs*2 + 3500)` — for the
   * shipped adapters min(24_000, 2*15_000+3_500) = 24_000, i.e. the RPC 30s
   * budget minus a 6s headroom. Each attempt is capped at
   * `min(deadline_total, now + requestTimeoutMs)` — EXCEPT the first attempt
   * of a non-GET (POO-382 review F2): it keeps the instance's full
   * single-attempt timeout, still bounded by an explicit caller
   * `options.deadlineAt`, so the budget never shortens a slow upload POST.
   * The backoff schedule is 500/1000/2000ms and another attempt is issued
   * only while `deadline_total - now - backoff > 1000` still leaves room to
   * matter.
   */
  private async requestWithRetry<T>(
    path: string,
    options: AdminRequestOptions,
    startedAt: number,
    retryBudgetMs: number,
  ): Promise<T> {
    const budgetMs = Math.min(retryBudgetMs, this.requestTimeoutMs * 2 + 3_500);
    const deadlineTotal = options.deadlineAt ?? startedAt + budgetMs;
    const backoffMs = [500, 1_000, 2_000];
    for (let attempt = 0; ; attempt += 1) {
      const attemptDeadline =
        attempt === 0 && options.method !== 'GET'
          // Review F2: the budget cap does not shorten the FIRST attempt of a
          // write — min(60s single-attempt timeout, explicit caller deadline).
          ? Math.min(options.deadlineAt ?? Number.POSITIVE_INFINITY, Date.now() + this.requestTimeoutMs)
          : Math.min(deadlineTotal, Date.now() + this.requestTimeoutMs);
      try {
        return await this.requestInner<T>(path, { ...options, deadlineAt: attemptDeadline });
      } catch (error) {
        this.observeRequestFailure(error, options.method, path, startedAt, options.traceId ?? '');
        if (!isRetryableAdminAttempt(error, options, path, this.noRetryErrorCodes)) throw error;
        const backoff = backoffMs[Math.min(attempt, backoffMs.length - 1)]!;
        // Another attempt is only worth issuing while the budget still leaves
        // it room to matter; otherwise the failure surfaces now.
        if (deadlineTotal - Date.now() - backoff <= 1_000) throw error;
        await new Promise<void>(resolve => setTimeout(resolve, backoff));
      }
    }
  }

  private observeRequestFailure(
    error: unknown,
    method: AdminRequestOptions['method'],
    path: string,
    startedAt: number,
    traceId: string,
  ): void {
    const observer = adminRequestObserver;
    if (!observer) return;
    try {
      const adminError = error instanceof AdminError ? error : undefined;
      observer({
        method,
        pathTemplate: toAdminPathTemplate(path),
        errorCode: adminError?.errorCode ?? 'UNKNOWN_ERROR',
        ...(typeof adminError?.status === 'number' ? { status: adminError.status } : {}),
        ...(adminError?.details?.requestId ? { requestId: adminError.details.requestId } : {}),
        traceId,
        durationMs: Date.now() - startedAt,
      });
    } catch {
      // Observation never changes the request outcome.
    }
  }

  private async requestInner<T>(path: string, options: AdminRequestOptions): Promise<T> {
    if (options.deadlineAt !== undefined && options.deadlineAt <= Date.now()) {
      throw new AdminError('Admin request timed out', 'TIMEOUT');
    }
    const identity = adminClientIdentity;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(identity ? buildAdminClientIdentityHeaders(identity) : {}),
      ...options.headers,
      // Last so a caller header cannot replace the trace of this request.
      [ADMIN_TRACE_ID_HEADER_NAME]: options.traceId ?? newAdminTraceId(),
    };
    if (options.accessToken) {
      headers.Authorization = `Bearer ${options.accessToken}`;
    }
    if (options.rawBody !== undefined) {
      headers['Content-Type'] = options.contentType ?? 'application/octet-stream';
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    const callerSignal = options.signal;
    const callerTimedOut = () => callerSignal?.reason?.name === 'TimeoutError';
    const abortFromCaller = () => controller.abort(new AdminError(
      callerTimedOut() ? 'Admin request timed out' : 'Admin request was aborted',
      callerTimedOut() ? 'TIMEOUT' : 'NETWORK_ERROR',
    ));
    if (callerSignal?.aborted) abortFromCaller();
    else callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new AdminError(
      'Admin request timed out',
      'TIMEOUT',
    );
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort(timeoutError);
        reject(timeoutError);
      }, options.deadlineAt === undefined ? this.requestTimeoutMs : Math.max(1, options.deadlineAt - Date.now()));
    });

    let response: Response | undefined;
    let data: unknown;
    try {
      ({ response, data } = await Promise.race([
        (async () => {
          const fetchedResponse = await fetch(`${this.adminUrl}${path}`, {
            method: options.method,
            headers,
            body: options.rawBody !== undefined
              // Uint8Array.from copies into a plain ArrayBuffer-backed view
              // (≤2MB) — BodyInit-compatible under every lib here.
              ? Uint8Array.from(options.rawBody)
              : options.body !== undefined ? JSON.stringify(options.body) : undefined,
            signal: controller.signal,
            ...(options.redirect ? { redirect: options.redirect } : {}),
          });
          // Preserve a definitive authorization status as soon as the response
          // headers arrive. The body remains deadline-bounded, but a half-open
          // 401/403 body must not be reclassified as a transport timeout.
          response = fetchedResponse;
          options.onResponse?.(fetchedResponse);
          if (options.redirect && (fetchedResponse.redirected || (fetchedResponse.status >= 300 && fetchedResponse.status < 400))) {
            void fetchedResponse.body?.cancel().catch(() => {});
            throw new MemberCircleInvalidResponseError();
          }
          return {
            response: fetchedResponse,
            data: options.readResponse ? await options.readResponse(fetchedResponse, controller.signal) : await this.readJson(fetchedResponse),
          };
        })(),
        timeoutPromise,
      ]));
    } catch (error) {
      if (response?.status === 401 || response?.status === 403
        || (options.readResponse && response && response.status >= 400)) {
        data = undefined;
      } else {
        if (timedOut || error === timeoutError || callerSignal?.aborted && callerTimedOut()) throw timeoutError;
        if (error instanceof MemberCircleInvalidResponseError) throw error;
        // POO-382: proof that the request never left the client (the
        // connection-refused family on the cause chain) is what makes a write
        // retry safe; a caller abort is never proof of anything.
        const definitelyNotSent = callerSignal?.aborted ? false : isDefinitelyNotSentCause(error);
        throw new AdminError('Failed to reach admin server', 'NETWORK_ERROR', {
          cause: error,
          ...(definitelyNotSent ? { definitelyNotSent } : {}),
        });
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      if (options.readResponse && response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }

    if (!response) {
      throw new AdminError('Failed to reach admin server', 'NETWORK_ERROR');
    }

    if (response.status === 304 && options.allowNotModified) {
      return undefined as T;
    }

    if (
      response.status === 401 &&
      options.accessToken &&
      !options.retryingAfterRefresh &&
      path !== '/api/auth/refresh' &&
      this.tokenStore
    ) {
      const originalAuthenticationError = this.createError(response, data);
      try {
        // POO-382: a concurrent channel's single-flight refresh may have
        // already rotated the token while THIS request was in flight. When
        // the store now holds a different access token, retry once directly
        // with it — no refresh call at all (the refresh that minted it
        // already happened on someone else's flight).
        const currentAccessToken = this.tokenStore.getAccessToken
          ? await this.withRequestDeadline(Promise.resolve(this.tokenStore.getAccessToken()), options.deadlineAt)
          : undefined;
        if (currentAccessToken && currentAccessToken !== options.accessToken) {
          options.onAccessTokenRefreshed?.(currentAccessToken);
          return this.requestInner<T>(path, { ...options, accessToken: currentAccessToken, retryingAfterRefresh: true });
        }
        const refreshToken = await this.withRequestDeadline(Promise.resolve(this.tokenStore.getRefreshToken()), options.deadlineAt);
        if (refreshToken) {
          // POO-382: join the process-wide single-flight refresh. This
          // caller's remaining deadline bounds only the WAIT (via
          // withRequestDeadline); the shared refresh itself runs on its
          // canonical context and survives this caller being timed out.
          const refreshed = await this.withRequestDeadline(this.refresh(refreshToken), options.deadlineAt);
          // POO-382 review F1: the tokenStore write-back is the flight
          // INITIATOR's job — it runs in the wire-settling continuation and
          // survives waiters giving up (a timed-out waiter used to drop the
          // rotation entirely). This caller only adopts the rotated access
          // token; calling onTokensRefreshed here too would double-persist
          // and re-anchor the store mid-rotation.
          options.onAccessTokenRefreshed?.(refreshed.accessToken);
          return this.requestInner<T>(path, { ...options, accessToken: refreshed.accessToken, retryingAfterRefresh: true });
        }
      } catch (refreshError) {
        // POO-314 review F7: a refresh that failed TEMPORARILY (429 / 5xx /
        // timeout / network) says nothing about the validity of these tokens.
        // Propagate the temporary error so callers classify the request as
        // retryable-offline and keep the stored credentials, instead of
        // reading the stale 401 as a definite refusal and deleting them at
        // the refresh boundary. Every other refresh/storage failure keeps the
        // original 401 — it is never downgraded.
        if (isTemporaryAdminWireFailure(refreshError)) throw refreshError;
        // Never downgrade an observed 401 because refresh/storage later failed.
        throw originalAuthenticationError;
      }
    }

    if (!response.ok) {
      throw this.createError(response, data);
    }

    return data as T;
  }

  private async withRequestDeadline<T>(promise: Promise<T>, deadlineAt?: number): Promise<T> {
    if (deadlineAt === undefined) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AdminError('Admin request timed out', 'TIMEOUT')), Math.max(0, deadlineAt - Date.now()));
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  private async readJson(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text) return undefined;

    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  private createError(response: Response, data: unknown): AdminError {
    const statusCode = this.errorCodeForStatus(response.status);
    const bodyCode = this.readAdminErrorCode(data);
    const errorCode = bodyCode ?? statusCode;
    const message = this.safeErrorMessage(response.status, errorCode);
    // POO-223: keep the server's request id so the failure can be correlated
    // server-side (header first — the proxy adds it in POL-292 — then the
    // JSON body polo-admin already returns). Same shape as before when absent.
    const requestId = this.readRequestId(response, data);
    const details = requestId
      ? { ...this.readSafeErrorDetails(data), requestId }
      : this.readSafeErrorDetails(data);

    return new AdminError(message, errorCode, {
      status: response.status,
      details,
      // POO-314 review F7: without a body machine code the code above is the
      // status fallback — mark it so the refresh boundary never reads a bare
      // 403 (HTML/WAF page) as a definite account verdict.
      ...(bodyCode === null ? { codeFromStatus: true } : {}),
    });
  }

  private readRequestId(response: Response, data: unknown): string | undefined {
    const header = response.headers?.get(REQUEST_ID_HEADER);
    if (header && REQUEST_ID_PATTERN.test(header)) return header;
    const body = this.readString(data, 'requestId') ?? this.readString(data, 'request_id');
    return body && REQUEST_ID_PATTERN.test(body) ? body : undefined;
  }

  private safeErrorMessage(
    status: number,
    errorCode: AdminErrorCode,
  ): string {
    return getSafeAdminErrorMessage(errorCode, status);
  }

  private readSafeErrorDetails(data: unknown): {
    retryAfter?: number;
    window?: SupportReportRateLimitWindow;
    assistantPreparation?: AssistantPreparationRejection;
    assistantSettlement?: AssistantSettlementAcknowledgement;
    editLease?: PcEditLeaseDto;
  } | undefined {
    if (!data || typeof data !== 'object') return undefined;
    const record = data as Record<string, unknown>;
    const nested = record.details && typeof record.details === 'object'
      ? (record.details as Record<string, unknown>)
      : undefined;
    const value = record.retryAfter ?? nested?.retryAfter;
    const retryAfter = (
      typeof value === 'number'
      && Number.isFinite(value)
      && value > 0
      && value <= MAX_RETRY_AFTER_SECONDS
    )
      ? Math.ceil(value)
      : undefined;
    // POO-226: the feedback endpoint says which quota was hit
    // (`details.window`); only a window it defines is kept.
    const window = SUPPORT_REPORT_RATE_LIMIT_WINDOWS.find(
      candidate => candidate === nested?.window || candidate === record.window,
    );
    // POO-408 (POO-194 route A): a combined prepare that was refused before
    // sending answers with the refusal receipt of THIS attempt. Only a receipt
    // the contract defines is kept — an off-shape body is dropped, never
    // trusted as evidence about the caller's own identity.
    const preparation = nested?.assistantPreparation;
    const assistantPreparation = preparation === undefined
      ? undefined
      : readAssistantPreparationRejection(preparation);
    // POO-409 W7 (POO-194 route A): a settlement whose closure was refused
    // after the fact still answers with the settled usage acknowledgement.
    // Only an acknowledgement the contract defines is kept — the fact it just
    // banked survives, and an off-shape body is never trusted as a receipt.
    const settlement = nested?.assistantSettlement;
    const assistantSettlement = settlement === undefined
      ? undefined
      : readAssistantSettlementAcknowledgement(settlement);
    // POO-450 U3 (POL-403): a 409 `pc_edit_lease_held` carries the CURRENT
    // valid holder in `details.editLease`. Only an annex the contract defines
    // is kept — an off-shape body is dropped, so the caller learns "someone
    // holds this" without ever trusting a loose payload about WHO.
    const editLease = readEditLeaseHolder(nested?.editLease);
    if (retryAfter === undefined && window === undefined && assistantPreparation === undefined && assistantSettlement === undefined && editLease === undefined) return undefined;
    return {
      ...(retryAfter !== undefined ? { retryAfter } : {}),
      ...(window !== undefined ? { window } : {}),
      ...(assistantPreparation !== undefined ? { assistantPreparation } : {}),
      ...(assistantSettlement !== undefined ? { assistantSettlement } : {}),
      ...(editLease !== undefined ? { editLease } : {}),
    };
  }

  private readAdminErrorCode(data: unknown): AdminErrorCode | null {
    const value =
      this.readString(data, 'errorCode') ??
      this.readString(data, 'code') ??
      this.readString(data, 'error') ??
      this.readNestedErrorCode(data);
    if (value && ADMIN_ERROR_CODE_ALIASES[value]) {
      return ADMIN_ERROR_CODE_ALIASES[value];
    }
    if (value && ADMIN_ERROR_CODES.has(value as AdminErrorCode)) {
      return value as AdminErrorCode;
    }
    return null;
  }

  /**
   * POO-196: the project-context envelope nests the wire code at
   * `error.code` (`{ error: { code, message } }` — PcErrorEnvelopeSchema).
   * Without this read every pc_* failure would degrade to the generic
   * status-derived code and erase the distinction callers branch on.
   */
  private readNestedErrorCode(data: unknown): string | null {
    if (!data || typeof data !== 'object') return null;
    const nested = (data as Record<string, unknown>).error;
    if (!nested || typeof nested !== 'object') return null;
    const value = (nested as Record<string, unknown>).code;
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private readSuccessResponse<T>(data: unknown, schema: ZodType<T>): T {
    const result = schema.safeParse(data);
    if (!result.success) {
      throw new AdminError('Admin response is invalid', 'SERVER_ERROR');
    }
    return result.data;
  }

  private readString(data: unknown, key: string): string | null {
    if (!data || typeof data !== 'object') return null;
    const value = (data as Record<string, unknown>)[key];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private errorCodeForStatus(status: number): AdminErrorCode {
    if (status === 401) return 'UNAUTHORIZED';
    if (status === 403) return 'FORBIDDEN';
    if (status === 404) return 'NOT_FOUND';
    if (status >= 400 && status < 500) return 'VALIDATION_ERROR';
    if (status >= 500) return 'SERVER_ERROR';
    return 'UNKNOWN_ERROR';
  }
}
