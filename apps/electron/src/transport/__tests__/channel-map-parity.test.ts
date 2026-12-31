import { describe, it, expect, mock } from 'bun:test'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcClient } from '@polo-ai/server-core/transport'
import type { ElectronAPI } from '../../shared/types'
import { buildClientApi } from '../build-api'
import { CHANNEL_MAP } from '../channel-map'

type AnyFn = (...args: any[]) => any

type FunctionKeys<T> = {
  [K in keyof T]-?: Extract<T[K], AnyFn> extends never ? never : K
}[keyof T] & string

type BrowserPaneKeys = `browserPane.${FunctionKeys<ElectronAPI['browserPane']>}`
type LocalAppKeys = `localApps.${FunctionKeys<ElectronAPI['localApps']>}`
type BrowserAreaKeys = `browserArea.${FunctionKeys<ElectronAPI['browserArea']>}`
type CanvasPaneKeys = `canvasPane.${FunctionKeys<ElectronAPI['canvasPane']>}`

// Methods excluded from CHANNEL_MAP because they are implemented directly in the preload
// (no IPC round-trip to the main process). Each reads local state or orchestrates client-side.
type ApiToChannelMapKeys = Exclude<
  FunctionKeys<ElectronAPI>,
  | 'performOAuth'
  | 'getTransportConnectionState'
  | 'getRuntimeEnvironment'
  | 'onTransportConnectionStateChanged'
  | 'reconnectTransport'
  | 'isChannelAvailable'
  | 'getSystemWarnings' // reads env var set at startup — no IPC needed
  | 'relaunchApp' // direct IPC to main process — not through WS RPC
  | 'removeWorkspace' // direct IPC to main process — modifies local config
  | 'getTerminalIntegrationStatus' // direct IPC to main process — local launcher inspection
  | 'installTerminalIntegration' // direct IPC to main process — local launcher mutation
  | 'uninstallTerminalIntegration' // direct IPC to main process — local launcher mutation
  | 'invokeOnServer' // direct IPC to main process — cross-server RPC
  | 'transferSessionToWorkspace' // direct IPC to main process — orchestrated remote transfer
  | 'onTransferProgress' // direct IPC listener — chunk upload progress
  | 'exportSessionToFile' // direct IPC to main process — save dialog + local file write
  | 'sendDeepLinkActionResult' // direct IPC to main process — webview protocol callback ack
  | 'onCircleReturnCandidate' // preload-implemented listener over the WS client (POO-70 B1 circle-return bridge, bootstrap.ts)
  | 'changeLanguage' // direct IPC to main process — syncs i18n language
  | 'getFilePath' // renderer-local — webUtils.getPathForFile, no IPC round-trip
> | BrowserPaneKeys | BrowserAreaKeys | LocalAppKeys | CanvasPaneKeys
type ChannelMapKeys = keyof typeof CHANNEL_MAP & string

type AssertNever<T extends never> = true

// Compile-time guardrails: if these fail, CHANNEL_MAP and ElectronAPI drifted.
const _missingFromMap: AssertNever<Exclude<ApiToChannelMapKeys, ChannelMapKeys>> = true
const _extraInMap: AssertNever<Exclude<ChannelMapKeys, ApiToChannelMapKeys>> = true

void _missingFromMap
void _extraInMap

describe('CHANNEL_MAP runtime contract', () => {
  it('has valid entry kinds and channels', () => {
    for (const [method, entry] of Object.entries(CHANNEL_MAP)) {
      expect(typeof method).toBe('string')
      expect(entry.type === 'invoke' || entry.type === 'listener').toBe(true)
      expect(typeof entry.channel).toBe('string')
      expect(entry.channel.length).toBeGreaterThan(0)

      if (entry.type === 'listener') {
        expect((entry as any).transform).toBeUndefined()
      }
    }
  })

  it('contains at least one listener and one invoke entry', () => {
    const values = Object.values(CHANNEL_MAP)
    expect(values.some((entry) => entry.type === 'listener')).toBe(true)
    expect(values.some((entry) => entry.type === 'invoke')).toBe(true)
  })

  it('routes catalog update metadata through the local-app RPC surface', async () => {
    expect(CHANNEL_MAP['localApps.setAvailableRelease']).toEqual({
      type: 'invoke',
      channel: RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE,
    })
    const invoke = mock(async () => ({ status: 'update_available' }))
    const client = {
      invoke,
      on: mock(() => () => {}),
    } as unknown as RpcClient
    const api = buildClientApi(client, CHANNEL_MAP)

    const catalogScope = {
      kind: 'catalog' as const,
      accountId: 'account-1',
      organizationId: 'organization-1',
      catalogAppId: 'demo.app',
    }
    await api.localApps.setAvailableRelease(catalogScope, { version: '2.0.0' })

    expect(invoke).toHaveBeenCalledWith(
      RPC_CHANNELS.localApps.SET_AVAILABLE_RELEASE,
      catalogScope,
      { version: '2.0.0' },
    )
  })

  it('routes host metadata and app catalog sync through local-only RPC', async () => {
    const calls: unknown[][] = []
    const client = {
      invoke: mock(async (...args: unknown[]) => {
        calls.push(args)
        return { success: true }
      }),
      on: mock(() => () => {}),
    } as unknown as RpcClient
    const api = buildClientApi(client, CHANNEL_MAP)

    await api.localApps.getHostInfo()
    await api.adminSyncAppCatalog('organization-1', { force: true })

    expect(calls).toEqual([
      [RPC_CHANNELS.localApps.GET_HOST_INFO],
      [RPC_CHANNELS.admin.SYNC_APP_CATALOG, 'organization-1', { force: true }],
    ])
  })

  it('forwards phone auth and password calls through the typed local RPC surface', async () => {
    const calls: unknown[][] = []
    const invoke = mock(async (...args: unknown[]) => {
      calls.push(args)
      return { success: true }
    })
    const client = {
      invoke,
      on: mock(() => () => {}),
    } as unknown as RpcClient
    const api = buildClientApi(client, CHANNEL_MAP)

    await api.adminGetAuthConfig()
    await api.adminGetPhoneAuthChallengeConfig()
    await api.adminSendPhoneAuthCode('13800138000', 'issuer-signed-token')
    await api.adminVerifyPhoneAuthCode('13800138000', '123456')
    await api.adminSetPassword('password-123')
    await api.adminDesktopLoginInit({ lang: 'zh' })
    await api.adminDesktopLoginPoll('flow-id', 'poll-token')

    expect(calls).toEqual([
      [RPC_CHANNELS.admin.GET_AUTH_CONFIG],
      [RPC_CHANNELS.admin.GET_PHONE_AUTH_CHALLENGE_CONFIG],
      [RPC_CHANNELS.admin.SEND_PHONE_AUTH_CODE, '13800138000', 'issuer-signed-token'],
      [RPC_CHANNELS.admin.VERIFY_PHONE_AUTH_CODE, '13800138000', '123456'],
      [RPC_CHANNELS.admin.SET_PASSWORD, 'password-123'],
      [RPC_CHANNELS.admin.DESKTOP_LOGIN_INIT, { lang: 'zh' }],
      [RPC_CHANNELS.admin.DESKTOP_LOGIN_POLL, 'flow-id', 'poll-token'],
    ])
  })

  it('exposes the POO-667 extAccess surface with codedErrors and the six listeners', () => {
    // 能力直通 (POO-667 C0): the six renderer methods are ALL invokeCoded —
    // the renderer's per-code recovery copy branches on the EXT_ACCESS_*
    // codes, which the context bridge would otherwise erase. The CLI-only
    // channels (pairRequest/pairStatus/capabilities/invoke) have NO renderer
    // entry by contract.
    for (const method of ['extAccessPairRespond', 'extAccessListPairs', 'extAccessRevokePair', 'extAccessSetEnabled', 'extAccessConfirmRespond', 'extAccessAuditTail'] as const) {
      expect(CHANNEL_MAP[method]).toEqual({
        type: 'invoke',
        channel: expect.any(String),
        codedErrors: true,
      })
    }
    expect(CHANNEL_MAP.extAccessPairRespond).toMatchObject({ channel: RPC_CHANNELS.extAccess.PAIR_RESPOND })
    expect(CHANNEL_MAP.extAccessListPairs).toMatchObject({ channel: RPC_CHANNELS.extAccess.LIST_PAIRS })
    expect(CHANNEL_MAP.extAccessRevokePair).toMatchObject({ channel: RPC_CHANNELS.extAccess.REVOKE_PAIR })
    expect(CHANNEL_MAP.extAccessSetEnabled).toMatchObject({ channel: RPC_CHANNELS.extAccess.SET_ENABLED })
    expect(CHANNEL_MAP.extAccessConfirmRespond).toMatchObject({ channel: RPC_CHANNELS.extAccess.CONFIRM_RESPOND })
    expect(CHANNEL_MAP.extAccessAuditTail).toMatchObject({ channel: RPC_CHANNELS.extAccess.AUDIT_TAIL })
    // The six listeners (patch 08) — five extAccess pushes + projectMembers:changed.
    expect(CHANNEL_MAP.onExtAccessPairRequested).toEqual({ type: 'listener', channel: RPC_CHANNELS.extAccess.PAIR_REQUESTED })
    expect(CHANNEL_MAP.onExtAccessPairResolved).toEqual({ type: 'listener', channel: RPC_CHANNELS.extAccess.PAIR_RESOLVED })
    expect(CHANNEL_MAP.onExtAccessConfirmRequested).toEqual({ type: 'listener', channel: RPC_CHANNELS.extAccess.CONFIRM_REQUESTED })
    expect(CHANNEL_MAP.onExtAccessConfirmResolved).toEqual({ type: 'listener', channel: RPC_CHANNELS.extAccess.CONFIRM_RESOLVED })
    expect(CHANNEL_MAP.onExtAccessChanged).toEqual({ type: 'listener', channel: RPC_CHANNELS.extAccess.CHANGED })
    expect(CHANNEL_MAP.onProjectMembersChanged).toEqual({ type: 'listener', channel: RPC_CHANNELS.projectMembers.CHANGED })
  })

  it('routes billing refresh through the local-only admin channel (POO-177 QUOTA-01)', async () => {
    expect(CHANNEL_MAP.adminRefreshBilling).toEqual({
      type: 'invoke',
      channel: RPC_CHANNELS.admin.REFRESH_BILLING,
    })
    const calls: unknown[][] = []
    const client = {
      invoke: mock(async (...args: unknown[]) => {
        calls.push(args)
        return { success: true }
      }),
      on: mock(() => () => {}),
    } as unknown as RpcClient
    const api = buildClientApi(client, CHANNEL_MAP)
    const input = {
      expectedProductSpaceId: '11111111-2222-3333-4444-555555555555',
      sessionId: 'session-1',
      expectedConnectionSlug: 'polo-space-11111111-2222-3333-4444-555555555555',
    }

    await api.adminRefreshBilling(input)

    expect(calls).toEqual([[RPC_CHANNELS.admin.REFRESH_BILLING, input]])
  })
})

it('R8 preload returns cloneable admission guidance for install/full START without losing successful results', async () => {
  const failure = { code: 'CIRCLE_ENTITLEMENT_REQUIRED', data: { reason: 'unknown', recovery: 'refresh_membership' } }
  const client = { invoke: mock(async () => { throw Object.assign(new Error('Refresh memberships'), failure) }), on: mock(() => () => {}) } as unknown as RpcClient
  const api = buildClientApi(client, CHANNEL_MAP)
  for (const call of [() => api.localApps.installProductSpaceBundle({} as any), () => api.localApps.start({ kind: 'product_space_runtime_start', app: {} } as any)]) {
    const clone = JSON.parse(JSON.stringify(await call()))
    expect(clone).toEqual({ kind: 'circle_entitlement_required', error: { code: failure.code, message: 'Refresh memberships', details: failure.data } })
  }
})
