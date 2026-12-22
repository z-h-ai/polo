/**
 * POO-474 · settings → 权限「网站」分组 data channel.
 *
 * The two new RPC channels (permissions:listWebsiteGrants /
 * permissions:deleteWebsiteGrant) must serve the CURRENT synchronous trusted
 * login's website/localSite forever records — never an RPC argument — and the
 * delete must route each row to its dedicated store revoke path (website =
 * origin+category, localSite = origin only). The card-resurfacing guarantee
 * (AUTHZ-SET-02: 删除后该网站该类别立即恢复弹卡) rides POO-472's query
 * semantics: the same remembered-grants store instance backs
 * createWebsiteGrantHints, so a revoked category flips grant.forever back to
 * false — the authorization core asks again.
 */
import { describe, expect, it, afterAll } from 'bun:test'
import { join } from 'path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

// Point POLO_AI_CONFIG_DIR at a scratch dir BEFORE any app module loads —
// CONFIG_DIR (and with it the default rememberedGrantsStore file) is computed
// at module-load time, so every import below must stay dynamic.
const scratchConfigDir = mkdtempSync(join(tmpdir(), 'polo-474-website-grants-'))
process.env.POLO_AI_CONFIG_DIR = scratchConfigDir

const { registerSettingsHandlers } = await import('../settings')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { rememberedGrantsStore } = await import('@polo-ai/shared/agent/core/remembered-grants-store')
const { createWebsiteGrantHints } = await import('../../../sessions/browser-local-grants')
import type { WebsiteGrantRecord } from '@polo-ai/shared/agent/core/remembered-grants-store'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handler-deps'

interface FakeServerState {
  handlers: Map<string, (ctx: RequestContext, ...args: never[]) => Promise<unknown> | unknown>
}

function makeFakeServer(): FakeServerState & RpcServer {
  const state: FakeServerState = { handlers: new Map() }
  const server = {
    handle(channel: string, handler: (ctx: RequestContext, ...args: never[]) => Promise<unknown> | unknown) {
      state.handlers.set(channel, handler)
    },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  } as unknown as RpcServer
  return Object.assign(server, { handlers: state.handlers })
}

const { setSyncTrustedProductSpaceAccountId } = await import('../trusted-product-space-account')

const server = makeFakeServer()
registerSettingsHandlers(server, { sessionManager: {}, platform: { appRootPath: scratchConfigDir, resourcesPath: scratchConfigDir, isPackaged: false } } as unknown as HandlerDeps)

const list = async (): Promise<WebsiteGrantRecord[]> =>
  (await server.handlers.get(RPC_CHANNELS.permissions.LIST_WEBSITE_GRANTS)!({} as RequestContext)) as WebsiteGrantRecord[]
const remove = async (kind: string, origin: string, category?: string) =>
  server.handlers.get(RPC_CHANNELS.permissions.DELETE_WEBSITE_GRANT)!({} as RequestContext, kind as never, origin as never, category as never)

const SITE = 'https://app.example.test'
const LOOPBACK = 'http://127.0.0.1:4173'
const ACCOUNT = 'account-474'

afterAll(() => {
  // The trusted-account mirror is process-global state; leave it clean.
  setSyncTrustedProductSpaceAccountId(null)
  // Review fix: the scratch config dir this file created must not leak —
  // mkdtemp alone would leave polo-474-website-grants-* behind.
  rmSync(scratchConfigDir, { recursive: true, force: true })
})

describe('settings website-grant channels (POO-474)', () => {
  it('lists the trusted account’s website and localSite rows with their tier', async () => {
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    rememberedGrantsStore.addWebsiteGrant(ACCOUNT, SITE, 'script')
    rememberedGrantsStore.addLocalSiteGrant(ACCOUNT, LOOPBACK)

    const rows = await list()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ kind: 'website', origin: SITE, category: 'script' })
    expect(rows[1]).toMatchObject({ kind: 'localSite', origin: LOOPBACK })
    expect(rows[1] && 'category' in rows[1] && rows[1].category !== undefined).toBe(false)
  })

  it('answers an empty list when no account is trusted', async () => {
    setSyncTrustedProductSpaceAccountId(null)
    expect(await list()).toEqual([])
  })

  it('revoking the website row flips the POO-472 query back to ask (AUTHZ-SET-02)', async () => {
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    rememberedGrantsStore.addWebsiteGrant(ACCOUNT, SITE, 'script')
    const hints = createWebsiteGrantHints({
      sessionId: 's1',
      accountId: () => ACCOUNT,
      attended: () => true,
      sessionHost: { has: () => false, add: () => {} } as never,
      store: rememberedGrantsStore,
    })
    // Remembered: the forever tier answers and the model would not ask.
    expect(hints({ origin: SITE, categories: ['script'] }).grant.forever).toBe(true)

    expect(await remove('website', SITE, 'script')).toEqual({ removed: true })

    // Revoked: the same query answers no grant — the card pops again.
    expect(hints({ origin: SITE, categories: ['script'] }).grant).toEqual({ session: false, forever: false })
    // The localSite row of the same account is untouched.
    expect(await list()).toHaveLength(1)
    expect(rememberedGrantsStore.hasLocalSiteGrant(ACCOUNT, LOOPBACK)).toBe(true)
  })

  it('revokes the localSite row through its dedicated path (no category)', async () => {
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    expect(await remove('localSite', LOOPBACK)).toEqual({ removed: true })
    expect(rememberedGrantsStore.hasLocalSiteGrant(ACCOUNT, LOOPBACK)).toBe(false)
    expect(await remove('localSite', LOOPBACK)).toEqual({ removed: false })
    expect(await list()).toEqual([])
  })

  it('revokes the localSite row through the IPC wire form (category=null)', async () => {
    // POO-475 D1: the renderer omits `category` on a localSite row
    // (RememberedGrantsSection passes record.category = undefined), but the
    // JSON wire format renders a trailing undefined ARG as null — the real
    // device delete arrived as (kind, origin, null) and died on the
    // carries-no-category guard. Deletion needs no category, so the empty
    // wire form must revoke through the same dedicated path.
    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    rememberedGrantsStore.addLocalSiteGrant(ACCOUNT, LOOPBACK)
    expect(await remove('localSite', LOOPBACK, null as never)).toEqual({ removed: true })
    expect(rememberedGrantsStore.hasLocalSiteGrant(ACCOUNT, LOOPBACK)).toBe(false)
    expect(await list()).toEqual([])
  })

  it('rejects caller bugs loudly: no account, wrong kind, bad or stray category', async () => {
    setSyncTrustedProductSpaceAccountId(null)
    await expect(remove('website', SITE, 'script')).rejects.toThrow(/trusted account/)

    setSyncTrustedProductSpaceAccountId(ACCOUNT)
    await expect(remove('app_folder', '/tmp', undefined)).rejects.toThrow(/Invalid website-grant kind/)
    await expect(remove('website', SITE, 'funds')).rejects.toThrow(/Invalid website-grant category/)
    await expect(remove('website', SITE, undefined)).rejects.toThrow(/Invalid website-grant category/)
    // The null wire form is NOT a category either — the website guard must
    // survive the POO-475 localSite normalization.
    await expect(remove('website', SITE, null as never)).rejects.toThrow(/Invalid website-grant category/)
    await expect(remove('localSite', LOOPBACK, 'script')).rejects.toThrow(/carries no category/)
  })

  it('never leaks another account’s rows through an RPC-supplied account', async () => {
    setSyncTrustedProductSpaceAccountId('account-other')
    rememberedGrantsStore.addWebsiteGrant('account-other', SITE, 'outbound')
    const rows = await list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ origin: SITE, category: 'outbound' })
    // The delete resolves the account server-side: a row of another account
    // cannot be addressed through this channel at all.
    expect(await remove('website', SITE, 'outbound')).toEqual({ removed: true })
    expect(rememberedGrantsStore.hasWebsiteGrant('account-other', SITE, 'outbound')).toBe(false)
    expect(rememberedGrantsStore.listWebsiteGrants(ACCOUNT)).toEqual([])
  })
})
