import type { PermissionRequest, CredentialRequest, CredentialResponse, QuestionRequest, QuestionResponse, PermissionResponseOptions } from '../../../../../shared/types'
import type { AdminApprovalRequestData } from './AdminApprovalRequest'

/**
 * Input mode determines which component is rendered in InputContainer
 */
export type InputMode = 'freeform' | 'structured'

/**
 * Types of structured input UIs
 */
export type StructuredInputType = 'permission' | 'credential' | 'admin_approval' | 'question'

/**
 * Union type for structured input data
 */
export type StructuredInputData =
  | { type: 'permission'; data: PermissionRequest }
  | { type: 'credential'; data: CredentialRequest }
  | { type: 'admin_approval'; data: AdminApprovalRequestData }
  | { type: 'question'; data: QuestionRequest }

/**
 * State for structured input
 */
export interface StructuredInputState {
  type: StructuredInputType
  data: PermissionRequest | CredentialRequest | AdminApprovalRequestData | QuestionRequest
}

/**
 * Response from permission request
 */
export interface PermissionResponse {
  browserActionDigest?: string
  browserActionPhase?: 'awaiting_authorization' | 'invalidated_before_dispatch' | 'dispatched_outcome_unknown'
  type: 'permission'
  allowed: boolean
  alwaysAllow: boolean
  /**
   * POO-425: extra options forwarded to the host. The project-level
   * 「始终允许」 button sends `{ persistent: true }`; servers that predate
   * the field ignore it (the grant degrades to session level). POO-473: the
   * browser action cards' 始终允许 button sends it too (rememberable website
   * cards → the POO-472 website store; the local preview card → the localSite
   * grant). Absent from once/deny answers, legacy cards and the rememberable
   * card's session-level answer.
   */
  options?: PermissionResponseOptions
}

/**
 * Response from admin approval request
 */
export interface AdminApprovalResponse {
  type: 'admin_approval'
  approved: boolean
  rememberForMinutes?: number
}

/**
 * Response from a question request (agent asked, user answered)
 */
export interface QuestionInputResponse {
  type: 'question'
  response: QuestionResponse
}

/**
 * Cancel action for a question request ("skip for now")
 */
export interface QuestionCancelResponse {
  type: 'question_cancel'
  requestId: string
}

/**
 * Union type for all structured responses
 */
export type StructuredResponse = PermissionResponse | CredentialResponse | AdminApprovalResponse | QuestionInputResponse | QuestionCancelResponse

// Re-export CredentialResponse for convenience
export type { CredentialResponse }
