// POO-422 (rule 02): type-only needs stay type-only, and the one runtime
// value (RPC_CHANNELS) comes from the zod-free protocol channels leaf —
// importing it through `../shared/types` would re-export the whole protocol
// schema chain (zod) onto the preload startup path.
import type { RpcClient } from '@polo-ai/server-core/transport/types'
import type { AdminDesktopLoginInitInput } from '@polo-ai/shared/admin/types'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'
import type { ElectronAPI } from '../shared/types'

type AdminPreloadApi = Pick<
  ElectronAPI,
  | 'adminLogin'
  | 'adminGetAuthConfig'
  | 'adminDesktopLoginInit'
  | 'adminDesktopLoginPoll'
  | 'adminGetPhoneAuthChallengeConfig'
  | 'adminSendPhoneAuthCode'
  | 'adminVerifyPhoneAuthCode'
  | 'adminSetPassword'
  | 'adminValidate'
  | 'adminPrefetchComputeSelection'
  | 'adminLogout'
  | 'adminGetStatus'
  | 'adminSyncConnections'
  | 'adminPaymentHandoff'
  | 'adminListEntries'
  | 'adminConsoleHandoff'
  | 'adminRefreshBilling'
  | 'adminSyncAppCatalog'
  | 'creatorAppPublish'
  | 'onAdminReauthRequired'
  | 'organizationList'
  | 'organizationCreate'
  | 'organizationPreviewJoin'
  | 'organizationAcceptJoin'
  | 'organizationListMembers'
  | 'organizationListInvitations'
  | 'organizationCreateInvitation'
  | 'organizationCancelInvitation'
  | 'organizationCreateJoinLink'
  | 'organizationRevokeJoinLink'
  | 'organizationUpdateMember'
  | 'organizationRemoveMember'
  | 'productSpaceList'
  | 'productSpaceListActiveExecutions'
  | 'productSpaceStopAllExecutions'
  | 'productSpaceStopExecution'
  | 'productSpaceRestrictActiveSpace'
  | 'productSpaceGetRestrictionState'
  | 'productSpaceGetCatalog'
  | 'productSpaceResolveLaunch'
  | 'productSpaceListSkills'
  | 'productSpaceSetSkillEnablement'
  | 'productSpaceInstallSkill'
  | 'productSpaceUninstallSkill'
  | 'productSpacePrepareSwitch'
  | 'productSpaceStopSwitchExecutions'
  | 'productSpaceCommitSwitch'
  | 'productSpaceCancelSwitch'
  | 'productSpaceRestoreOfflineView'
  | 'productSpaceRevokeActiveContext'
  | 'productSpaceCleanupLegacyState'
  | 'memberCircles'
  | 'adminGetMyProfile'
  | 'adminFetchAvatarImage'
  | 'adminUpdateMyProfile'
  | 'adminUploadMyAvatar'
  | 'adminDeleteMyAvatar'
  | 'adminUpdateMyEnterpriseMembershipName'
>

export function buildAdminPreloadApi(
  client: Pick<RpcClient, 'invoke' | 'on'>,
): AdminPreloadApi {
  return {
    productSpaceListSkills: spaceId => client.invoke(RPC_CHANNELS.productSpace.LIST_SKILLS, spaceId),
    productSpaceSetSkillEnablement: (spaceId, instanceId, enabled) =>
      client.invoke(RPC_CHANNELS.productSpace.SET_SKILL_ENABLEMENT, spaceId, instanceId, enabled),
    productSpaceInstallSkill: input => client.invoke(RPC_CHANNELS.productSpace.INSTALL_SKILL, input),
    productSpaceUninstallSkill: input => client.invoke(RPC_CHANNELS.productSpace.UNINSTALL_SKILL, input),
    adminLogin: (identifier, password) =>
      client.invoke(RPC_CHANNELS.admin.LOGIN, identifier, password),
    adminGetAuthConfig: () =>
      client.invoke(RPC_CHANNELS.admin.GET_AUTH_CONFIG),
    // POO-338: the browser-login flow's two secrets travel renderer↔local
    // server verbatim (LOCAL_ONLY channel); the authorize URL is opened by
    // the renderer through the existing shell.OPEN_URL channel, never by a
    // workspace server.
    adminDesktopLoginInit: (input?: AdminDesktopLoginInitInput) =>
      client.invoke(RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT, input),
    adminDesktopLoginPoll: (flowId, pollToken) =>
      client.invoke(RPC_CHANNELS.admin.DESKTOP_LOGIN_POLL, flowId, pollToken),
    adminGetPhoneAuthChallengeConfig: () =>
      client.invoke(RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG),
    adminSendPhoneAuthCode: (phone, challengeToken) =>
      client.invoke(RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE, phone, challengeToken),
    adminVerifyPhoneAuthCode: (phone, code) =>
      client.invoke(RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE, phone, code),
    adminSetPassword: password =>
      client.invoke(RPC_CHANNELS.admin.SET_PASSWORD, password),
    adminValidate: () =>
      client.invoke(RPC_CHANNELS.admin.VALIDATE),
    // POO-415: compute-selection cache warm-up — the main side swallows every
    // failure, so the renderer fire-and-forgets it.
    adminPrefetchComputeSelection: () =>
      client.invoke(RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION),
    adminLogout: () =>
      client.invoke(RPC_CHANNELS.admin.LOGOUT),
    adminGetStatus: () =>
      client.invoke(RPC_CHANNELS.admin.GET_STATUS),
    adminPaymentHandoff: () => client.invoke(RPC_CHANNELS.admin.PAYMENT_HANDOFF),
    adminListEntries: () => client.invoke(RPC_CHANNELS.admin.LIST_ADMIN_ENTRIES),
    adminConsoleHandoff: input => client.invoke(RPC_CHANNELS.admin.CONSOLE_HANDOFF, input),
    // Comparison input travels verbatim; the main process validates it
    // against the trusted scope (POO-177 QUOTA-01).
    adminRefreshBilling: input => client.invoke(RPC_CHANNELS.admin.REFRESH_BILLING, input),
    adminSyncConnections: () =>
      client.invoke(RPC_CHANNELS.admin.SYNC_CONNECTIONS),
    adminSyncAppCatalog: (organizationId, options) =>
      client.invoke(RPC_CHANNELS.admin.SYNC_APP_CATALOG, organizationId, options),
    creatorAppPublish: input =>
      client.invoke(RPC_CHANNELS.admin.PUBLISH_CREATOR_APP, input),
    onAdminReauthRequired: callback =>
      client.on('admin:reauthRequired', callback),
    organizationList: () =>
      client.invoke(RPC_CHANNELS.admin.LIST_ORGANIZATIONS),
    organizationCreate: input =>
      client.invoke(RPC_CHANNELS.admin.CREATE_ORGANIZATION, input),
    organizationPreviewJoin: token =>
      client.invoke(RPC_CHANNELS.admin.PREVIEW_ORGANIZATION_JOIN, token),
    organizationAcceptJoin: token =>
      client.invoke(RPC_CHANNELS.admin.ACCEPT_ORGANIZATION_JOIN, token),
    organizationListMembers: organizationId =>
      client.invoke(RPC_CHANNELS.admin.LIST_ORGANIZATION_MEMBERS, organizationId),
    organizationListInvitations: organizationId =>
      client.invoke(RPC_CHANNELS.admin.LIST_ORGANIZATION_INVITATIONS, organizationId),
    organizationCreateInvitation: (organizationId, input) =>
      client.invoke(RPC_CHANNELS.admin.CREATE_ORGANIZATION_INVITATION, organizationId, input),
    organizationCancelInvitation: (organizationId, invitationId) =>
      client.invoke(RPC_CHANNELS.admin.CANCEL_ORGANIZATION_INVITATION, organizationId, invitationId),
    organizationCreateJoinLink: (organizationId, input) =>
      client.invoke(RPC_CHANNELS.admin.CREATE_ORGANIZATION_JOIN_LINK, organizationId, input),
    organizationRevokeJoinLink: (organizationId, joinLinkId) =>
      client.invoke(RPC_CHANNELS.admin.REVOKE_ORGANIZATION_JOIN_LINK, organizationId, joinLinkId),
    organizationUpdateMember: (organizationId, memberId, input) =>
      client.invoke(RPC_CHANNELS.admin.UPDATE_ORGANIZATION_MEMBER, organizationId, memberId, input),
    organizationRemoveMember: (organizationId, memberId, reason) =>
      client.invoke(RPC_CHANNELS.admin.REMOVE_ORGANIZATION_MEMBER, organizationId, memberId, reason),
    productSpaceList: () => {
      const fallback = client.invoke(RPC_CHANNELS.admin.LIST_PRODUCT_SPACES)
      return fallback.then(result => {
        if (result.success) return result
        return {
          success: false,
          errorCode: result.errorCode ?? 'SERVER_ERROR',
          message: result.message ?? 'ProductSpace list request failed',
          contractUnsupported: result.errorCode === 'product_space_contract_unsupported',
        }
      })
    },
    productSpaceListActiveExecutions: (accountId, productSpaceId) =>
      client.invoke(RPC_CHANNELS.productSpace.LIST_ACTIVE_EXECUTIONS, accountId, productSpaceId),
    productSpaceStopExecution: (token, executionId) =>
      client.invoke(RPC_CHANNELS.productSpace.STOP_EXECUTION, token, executionId),
    productSpaceRestrictActiveSpace: (accountId, productSpaceId, restricted) =>
      client.invoke(RPC_CHANNELS.productSpace.RESTRICT_ACTIVE_SPACE, accountId, productSpaceId, restricted),
    productSpaceGetRestrictionState: (accountId, productSpaceId) =>
      client.invoke(RPC_CHANNELS.productSpace.GET_RESTRICTION_STATE, accountId, productSpaceId),
    productSpaceStopAllExecutions: (accountId, productSpaceId) =>
      client.invoke(RPC_CHANNELS.productSpace.STOP_ALL_EXECUTIONS, accountId, productSpaceId),
    productSpaceGetCatalog: (productSpaceId, knownRevision) =>
      client.invoke(RPC_CHANNELS.productSpace.CATALOG, productSpaceId, knownRevision),
    productSpaceResolveLaunch: (productSpaceId, catalogEntryId) =>
      client.invoke(RPC_CHANNELS.productSpace.RESOLVE_LAUNCH, productSpaceId, catalogEntryId),
    productSpacePrepareSwitch: targetProductSpaceId =>
      client.invoke(RPC_CHANNELS.productSpace.PREPARE_SWITCH, targetProductSpaceId),
    productSpaceStopSwitchExecutions: token =>
      client.invoke(RPC_CHANNELS.productSpace.STOP_SWITCH_EXECUTIONS, token),
    productSpaceCommitSwitch: (token, targetProductSpaceId) =>
      client.invoke(RPC_CHANNELS.productSpace.COMMIT_SWITCH, token, targetProductSpaceId),
    productSpaceCancelSwitch: token =>
      client.invoke(RPC_CHANNELS.productSpace.CANCEL_SWITCH, token),
    productSpaceRestoreOfflineView: () =>
      client.invoke(RPC_CHANNELS.productSpace.RESTORE_OFFLINE_VIEW),
    productSpaceRevokeActiveContext: () =>
      client.invoke(RPC_CHANNELS.productSpace.REVOKE_ACTIVE_CONTEXT),
    productSpaceCleanupLegacyState: () =>
      client.invoke(RPC_CHANNELS.productSpace.CLEANUP_LEGACY_STATE),
    // Member circles (POO-70 C1): forward the addressing id only — the main
    // process derives the permission subject from the trusted Admin session,
    // so no userId is ever sent (P70-CIRCLE-API-01).
    memberCircles: {
      list: () => client.invoke(RPC_CHANNELS.memberCircles.LIST),
      listMemberships: () => client.invoke(RPC_CHANNELS.memberCircles.LIST_MEMBERSHIPS),
      previewRenewal: membershipId =>
        client.invoke(RPC_CHANNELS.memberCircles.PREVIEW_RENEWAL, membershipId),
      leave: membershipId =>
        client.invoke(RPC_CHANNELS.memberCircles.LEAVE, membershipId),
      getOrder: orderId =>
        client.invoke(RPC_CHANNELS.memberCircles.GET_ORDER, orderId),
      getCheckoutResult: orderId =>
        client.invoke(RPC_CHANNELS.memberCircles.GET_CHECKOUT_RESULT, orderId),
      getUpdates: circleId =>
        client.invoke(RPC_CHANNELS.memberCircles.GET_UPDATES, circleId),
      getProfile: circleId =>
        client.invoke(RPC_CHANNELS.memberCircles.GET_PROFILE, circleId),
      getSupport: () => client.invoke(RPC_CHANNELS.memberCircles.GET_SUPPORT),
    },
    // POO-487: self identity — the subject derives from the trusted Admin
    // session; avatar bytes travel renderer→local server only.
    adminGetMyProfile: () => client.invoke(RPC_CHANNELS.admin.GET_ME_PROFILE),
    adminFetchAvatarImage: path => client.invoke(RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE, path),
    adminUpdateMyProfile: displayName =>
      client.invoke(RPC_CHANNELS.admin.UPDATE_ME_PROFILE, { displayName }),
    adminUploadMyAvatar: (bytes, mime) =>
      client.invoke(RPC_CHANNELS.admin.UPLOAD_MY_AVATAR, { bytes, mime }),
    adminDeleteMyAvatar: () =>
      client.invoke(RPC_CHANNELS.admin.DELETE_MY_AVATAR),
    adminUpdateMyEnterpriseMembershipName: (enterpriseId, name) =>
      client.invoke(RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME, { enterpriseId, name }),
  }
}
