/**
 * POO-422 (rule 03) — wire error-code constants of the five admin HTTP
 * contracts, in ONE zod-free leaf module.
 *
 * The arrays below are VALUE MIRRORS of the constants defined inside the
 * contract modules:
 * - PC_ERROR_CODES / PcErrorCode                    ← ./project-context-contract.ts (GENERATED — do not edit)
 * - PROJECT_ERROR_CODES / ProjectErrorCode          ← ./project-contract.ts (frozen contract, both-repo reviewed)
 * - CLIENT_ENTERPRISE_ERROR_CODES / ClientEnterpriseErrorCode ← ./client-enterprise-contract.ts (GENERATED — do not edit)
 * - PROJECT_SKILLS_ERROR_CODES / ProjectSkillsErrorCode       ← ./project-skills-contract.ts (GENERATED — do not edit)
 * - PAUTO_ERROR_CODES / ProjectAutomationsErrorCode           ← ./project-automations-contract.ts (GENERATED — do not edit)
 *
 * Why a mirror instead of a re-export: every one of those contract modules
 * imports `zod` and builds its schemas at module top level, so importing the
 * codes through them drags the whole schema chain (hundreds of schema
 * constructions) into whoever only needs the code values. `protocol/types.ts`
 * spreads these arrays into its transport whitelist (`KNOWN_ERROR_CODES`),
 * which put zod on the Electron preload's startup path (POO-422). The
 * GENERATED/frozen contract files cannot be restructured to re-export from a
 * leaf (their headers forbid hand edits; polo-admin reviews their exact
 * bytes), so this leaf mirrors the five lists and
 * `protocol/__tests__/protocol-code-leaves.test.ts` asserts DEEP EQUALITY
 * against the contract modules — a generated code added/renamed without
 * updating this leaf cannot ship.
 *
 * The mirrored lists follow each contract's own evolution rule: append only,
 * never rename. Order is irrelevant to consumers (whitelist Set + type
 * unions) but kept identical to the source file for reviewability.
 */

// ── Mirror of project-context-contract.ts (poo261-contract-r1) ──────────────
export const PC_ERROR_CODES = [
  "pc_forbidden",
  "pc_not_found",
  "pc_feature_disabled",
  "pc_read_only",
  "pc_library_not_ready",
  "pc_validation_error",
  "pc_revision_conflict",
  "pc_replace_not_uploader",
  "pc_confirmed_required",
  "pc_upload_not_found",
  "pc_upload_expired",
  "pc_upload_too_large",
  "pc_upload_failed",
  "pc_content_not_indexed",
  "pc_trash_expired",
  // POL-403 edit lease: acquire/renew ran into ANOTHER member's still-valid
  // marker (or a release was attempted on one). 409; details.editLease
  // carries the current valid holder.
  "pc_edit_lease_held",
  // Client-side transport codes (adjudication D7): an unreachable admin and
  // a signed-out member are distinct, actionable states.
  "pc_service_unavailable",
  "pc_signin_required",
] as const
export type PcErrorCode = (typeof PC_ERROR_CODES)[number]

// ── Mirror of project-contract.ts (poo205-contract-r1/r2) ───────────────────
export const PROJECT_ERROR_CODES = [
  'prj_forbidden',
  'prj_not_found',
  'prj_validation_error',
  'prj_space_mismatch',
  'prj_member_not_in_organization',
  'prj_last_owner',
  'prj_service_unavailable',
  'prj_signin_required',
  'myapps_forbidden',
  'myapps_not_found',
  'myapps_validation_error',
  'myapps_publish_unavailable_in_personal',
  'myapps_quota_exceeded',
  'myapps_payload_invalid',
  'myapps_payload_too_large',
  'myapps_service_unavailable',
  'myapps_signin_required',
  // POO-205 A3b: the space write gate (governance suspension, closing,
  // billing overdue) refuses saves AND publishes with this 409 code.
  'myapps_space_restricted',
  // POL-309 (poo205-contract-r2): account-owned (personal-space) projects.
  'prj_name_conflict',                   // 409
  'prj_members_unavailable_in_personal', // 422
] as const
export type ProjectErrorCode = (typeof PROJECT_ERROR_CODES)[number]

// ── Mirror of client-enterprise-contract.ts ─────────────────────────────────
export const CLIENT_ENTERPRISE_ERROR_CODES = [
  "unauthorized",
  "token_revoked",
  "account_disabled",
  "forbidden",
  "not_found",
  "validation_error",
  "unsupported_media_type",
  "phone_verification_required",
  "account_enterprise_exists",
  "account_changed",
  "idempotency_conflict",
  "idempotency_recovery_failed",
  "legacy_projection_inconsistent",
  "target_already_member",
  "email_delivery_unavailable",
  "enterprise_unique_constraint_conflict",
  /** E2-2: the deployment's public origin is missing or malformed, so no
   * trusted link can be built and the invitation is NOT created (zero write).
   * Additive: never reuse a removed code. */
  "invitation_origin_unavailable",
  /** POO-196 R3 (D5): the caller has no (or an ambiguous) valid organization
   * membership to source colleagues from, or the referenced source enterprise
   * is not that membership. Additive. */
  "colleague_source_unavailable",
  /** POO-196 R3 (D5): the selected colleague has no verified contact the
   * server may resolve a targeted invitation onto (or their account cannot
   * receive one). Additive. */
  "colleague_target_unavailable",
  /** POO-196 R3 (D6/D7): the negotiated contract version is not implemented
   * by this deployment. Additive. */
  "contract_version_unsupported",
] as const
export type ClientEnterpriseErrorCode = (typeof CLIENT_ENTERPRISE_ERROR_CODES)[number]

// ── Mirror of project-skills-contract.ts (v2) ───────────────────────────────
export const PROJECT_SKILLS_ERROR_CODES = [
  "pskill_signin_required",
  "pskill_not_member",
  "pskill_forbidden",
  "pskill_not_found",
  "pskill_slug_conflict",
  "pskill_validation_error",
  "pskill_invalid_package",
  "pskill_payload_too_large",
  "pskill_export_too_large",
  "pskill_quota_exceeded",
  "pskill_storage_unavailable",
  "pskill_service_unavailable",
  // POO-268: per-account in-flight upload gate (429 before large body buffering):
  "pskill_upload_busy",
  // v2 (collaborative editing):
  "pskill_revision_conflict", // 409 baseVersion (or proposal baseVersion) ≠ current version
  "pskill_note_required", // 422 member submission with a blank "what changed" note
  "pskill_not_direct_editor", // 403 non-direct-editor calling publish/rollback/PATCH
  "pskill_proposal_forbidden", // 403 direct editor attempting the proposal channel
  "pskill_proposal_not_pending", // 409 adopt/reject on a non-pending proposal
  // POL-309 (poo205-contract-r2): account-owned (personal-space) projects.
  "pskill_proposal_unavailable_in_personal", // 422
] as const
export type ProjectSkillsErrorCode = (typeof PROJECT_SKILLS_ERROR_CODES)[number]

// ── Mirror of project-automations-contract.ts (POO-496, POL-416) ────────────
export const PAUTO_ERROR_CODES = [
  "pauto_signin_required", // 401 not signed in, or the session expired
  "pauto_not_member", // 403 authenticated caller is not a (personal-)project member — never leaks project existence
  "pauto_forbidden", // 403 write on an automation the caller neither created nor manages (creator/project-manager rule)
  "pauto_not_found", // 404 missing project or automation
  "pauto_validation_error", // 400 body does not match the contract (415 when the request media type is unsupported; 413 on oversized bodies)
  "pauto_service_unavailable", // 500 unexpected error or dependency failure
] as const
export type ProjectAutomationsErrorCode = (typeof PAUTO_ERROR_CODES)[number]
