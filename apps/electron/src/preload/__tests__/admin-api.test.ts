import { describe, expect, it, mock } from 'bun:test'
import { RPC_CHANNELS } from '../../shared/types'
import { buildAdminPreloadApi } from '../admin-api'

describe('admin preload RPC chain', () => {
  it('forwards the minimal typed arguments for every phone auth operation', async () => {
    const calls: unknown[][] = []
    const api = buildAdminPreloadApi({
      invoke: mock(async (...args: unknown[]) => {
        calls.push(args)
        return { success: true }
      }),
      on: mock(() => () => {}),
    })

    await api.adminGetAuthConfig()
    await api.adminGetPhoneAuthChallengeConfig()
    await api.adminSendPhoneAuthCode('13800138000', 'issuer-signed-opaque-token')
    await api.adminVerifyPhoneAuthCode('13800138000', '123456')
    await api.adminSetPassword('password-123')

    expect(calls).toEqual([
      [RPC_CHANNELS.admin.GET_AUTH_CONFIG],
      [RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG],
      [
        RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE,
        '13800138000',
        'issuer-signed-opaque-token',
      ],
      [RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE, '13800138000', '123456'],
      [RPC_CHANNELS.admin.SET_PASSWORD, 'password-123'],
    ])
  })

  it('keeps username password login and reauth events on the existing channels', async () => {
    const invoke = mock(async () => ({ success: true }))
    const on = mock(() => () => {})
    const api = buildAdminPreloadApi({ invoke, on })
    const listener = mock(() => {})

    await api.adminLogin('legacy-username', 'password-123')
    api.onAdminReauthRequired(listener)

    expect(invoke).toHaveBeenCalledWith(
      RPC_CHANNELS.admin.LOGIN,
      'legacy-username',
      'password-123',
    )
    expect(on).toHaveBeenCalledWith('admin:reauthRequired', listener)
  })

  it('POO-401: forwards the optional UI language on the browser-login init channel', async () => {
    const calls: unknown[][] = []
    const api = buildAdminPreloadApi({
      invoke: mock(async (...args: unknown[]) => {
        calls.push(args)
        return { success: true }
      }),
      on: mock(() => () => {}),
    })

    await api.adminDesktopLoginInit({ lang: 'zh' })
    await api.adminDesktopLoginInit()

    expect(calls).toEqual([
      [RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT, { lang: 'zh' }],
      [RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT, undefined],
    ])
  })

  it('forwards organization operations without mixing in workspaceId', async () => {
    const calls: unknown[][] = []
    const api = buildAdminPreloadApi({
      invoke: mock(async (...args: unknown[]) => {
        calls.push(args)
        return { success: true }
      }),
      on: mock(() => () => {}),
    })
    const organizationId = '11111111-1111-4111-8111-111111111111'
    const resourceId = '22222222-2222-4222-8222-222222222222'
    const token = 'join-token-12345678901234567890'

    await api.organizationList()
    await api.adminSyncAppCatalog(organizationId, { force: true })
    await api.organizationCreate({
      type: 'creator_space',
      name: 'Studio',
      purpose: 'Publish apps',
      idempotencyKey: 'request-1',
    })
    await api.organizationPreviewJoin(token)
    await api.organizationAcceptJoin(token)
    await api.organizationListMembers(organizationId)
    await api.organizationListInvitations(organizationId)
    await api.organizationCreateInvitation(organizationId, { maxUses: 10 })
    await api.organizationCancelInvitation(organizationId, resourceId)
    await api.organizationCreateJoinLink(organizationId, { maxUses: null })
    await api.organizationRevokeJoinLink(organizationId, resourceId)
    await api.organizationUpdateMember(organizationId, resourceId, { role: 'manager' })
    await api.organizationRemoveMember(organizationId, resourceId, 'Left team')

    expect(calls).toEqual([
      [RPC_CHANNELS.admin.LIST_ORGANIZATIONS],
      [RPC_CHANNELS.admin.SYNC_APP_CATALOG, organizationId, { force: true }],
      [
        RPC_CHANNELS.admin.CREATE_ORGANIZATION,
        {
          type: 'creator_space',
          name: 'Studio',
          purpose: 'Publish apps',
          idempotencyKey: 'request-1',
        },
      ],
      [RPC_CHANNELS.admin.PREVIEW_ORGANIZATION_JOIN, token],
      [RPC_CHANNELS.admin.ACCEPT_ORGANIZATION_JOIN, token],
      [RPC_CHANNELS.admin.LIST_ORGANIZATION_MEMBERS, organizationId],
      [RPC_CHANNELS.admin.LIST_ORGANIZATION_INVITATIONS, organizationId],
      [RPC_CHANNELS.admin.CREATE_ORGANIZATION_INVITATION, organizationId, { maxUses: 10 }],
      [RPC_CHANNELS.admin.CANCEL_ORGANIZATION_INVITATION, organizationId, resourceId],
      [RPC_CHANNELS.admin.CREATE_ORGANIZATION_JOIN_LINK, organizationId, { maxUses: null }],
      [RPC_CHANNELS.admin.REVOKE_ORGANIZATION_JOIN_LINK, organizationId, resourceId],
      [
        RPC_CHANNELS.admin.UPDATE_ORGANIZATION_MEMBER,
        organizationId,
        resourceId,
        { role: 'manager' },
      ],
      [
        RPC_CHANNELS.admin.REMOVE_ORGANIZATION_MEMBER,
        organizationId,
        resourceId,
        'Left team',
      ],
    ])
  })

  it('forwards the billing refresh comparison input verbatim (POO-177 QUOTA-01)', async () => {
    const calls: unknown[][] = []
    const api = buildAdminPreloadApi({
      invoke: mock(async (...args: unknown[]) => {
        calls.push(args)
        return { success: true }
      }),
      on: mock(() => () => {}),
    })
    const input = {
      expectedProductSpaceId: '11111111-2222-3333-4444-555555555555',
      sessionId: 'session-1',
      expectedConnectionSlug: 'polo-space-11111111-2222-3333-4444-555555555555',
    }

    await api.adminRefreshBilling(input)

    expect(calls).toEqual([[RPC_CHANNELS.admin.REFRESH_BILLING, input]])
  })

  it('POO-415: forwards the compute-selection warm-up to its channel with no arguments', async () => {
    const invoke = mock(async () => ({ prefetched: true }))
    const on = mock(() => () => {})
    const api = buildAdminPreloadApi({ invoke, on })

    await api.adminValidate()
    await api.adminPrefetchComputeSelection()

    expect(invoke).toHaveBeenNthCalledWith(1, RPC_CHANNELS.admin.VALIDATE)
    expect(invoke).toHaveBeenNthCalledWith(2, RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION)
  })

  // POO-487 review C3: the six self-identity preload wrappers forward EXACTLY
  // their typed arguments on the identity channels — no extra payload ever
  // rides the bridge (the subject is always the trusted session server-side).
  it('POO-487: forwards the six self-identity wrappers with minimal typed arguments', async () => {
    const calls: unknown[][] = []
    const api = buildAdminPreloadApi({
      invoke: mock(async (...args: unknown[]) => {
        calls.push(args)
        return { success: true }
      }),
      on: mock(() => () => {}),
    })
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

    await api.adminGetMyProfile()
    await api.adminFetchAvatarImage('/api/avatars/user-1?v=abcd1234')
    await api.adminUpdateMyProfile('王小工')
    await api.adminUploadMyAvatar(bytes, 'image/png')
    await api.adminDeleteMyAvatar()
    await api.adminUpdateMyEnterpriseMembershipName(
      '11111111-1111-4111-8111-111111111111',
      '道客里的王小工',
    )

    // The write wrappers wrap their fields in ONE command object (the wire
    // input schema shape); reads carry no payload at all.
    expect(calls).toEqual([
      [RPC_CHANNELS.admin.GET_ME_PROFILE],
      [RPC_CHANNELS.admin.FETCH_AVATAR_IMAGE, '/api/avatars/user-1?v=abcd1234'],
      [RPC_CHANNELS.admin.UPDATE_ME_PROFILE, { displayName: '王小工' }],
      [RPC_CHANNELS.admin.UPLOAD_MY_AVATAR, { bytes, mime: 'image/png' }],
      [RPC_CHANNELS.admin.DELETE_MY_AVATAR],
      [
        RPC_CHANNELS.admin.UPDATE_MY_ENTERPRISE_MEMBERSHIP_NAME,
        { enterpriseId: '11111111-1111-4111-8111-111111111111', name: '道客里的王小工' },
      ],
    ])
  })
})
