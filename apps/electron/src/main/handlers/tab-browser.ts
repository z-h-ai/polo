import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import {
  AccountIdSchema,
  createProductSpaceContextKey,
  ProductSpaceIdSchema,
  type AccountId,
  type ProductSpaceId,
} from '@polo-ai/shared/product-spaces'
import type { AppDefinition } from '../../shared/tab-browser-types'
import type { HandlerDeps } from './handler-deps'
import { resolveTrustedProductSpaceAccountId } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import {
  getRuntimeActiveProductSpace,
  isRuntimeFenceBoundToAccount,
} from '@polo-ai/server-core/runtime/product-space-executions'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.tabBrowser.GET_APPS,
  RPC_CHANNELS.tabBrowser.SAVE_APPS,
] as const

/** Exported for the persistence round-trip tests (the POO-539 merge key and
 * the POO-538 icon pick both die silently if this projection drops them). */
export function normalizeApps(apps: unknown): AppDefinition[] {
  if (!Array.isArray(apps)) return []

  return apps
    .filter((app): app is AppDefinition => (
      Boolean(app)
      && typeof app.id === 'string'
      && typeof app.name === 'string'
      && typeof app.url === 'string'
      && (app.type === 'builtin' || app.type === 'webapp')
      && typeof app.createdAt === 'number'
      && typeof app.order === 'number'
    ))
    .map((app) => ({
      id: app.id,
      name: app.name,
      url: app.url,
      iconUrl: typeof app.iconUrl === 'string' ? app.iconUrl : undefined,
      // POO-538 (Q13-A) + POO-539: the icon spec AND the save idempotency
      // sourceKey must survive the persisted round-trip — the icon renders
      // everywhere the app is listed and the sourceKey is the home merge key
      // tying this entry to its space row. Both are shape/bound-gated here: a
      // malformed pick degrades to the letter tile renderer-side, a bad key
      // drops (the row then merges only through the legacy migration) — never
      // a failed load.
      icon: app.icon !== undefined
        && typeof app.icon === 'object' && app.icon !== null
        && typeof (app.icon as { glyph?: unknown }).glyph === 'string'
        && (app.icon as { glyph: string }).glyph.length > 0
        && typeof (app.icon as { palette?: unknown }).palette === 'number'
        && Number.isInteger((app.icon as { palette: number }).palette)
        ? { glyph: (app.icon as { glyph: string }).glyph, palette: (app.icon as { palette: number }).palette }
        : undefined,
      sourceKey: typeof app.sourceKey === 'string'
        && app.sourceKey.length > 0
        && app.sourceKey.length <= 256
        ? app.sourceKey
        : undefined,
      type: app.type,
      createdAt: app.createdAt,
      order: app.order,
    }))
}

export interface TabBrowserDeps {
  windowManager?: HandlerDeps['windowManager']
}

/** Main-trusted window → Workspace mapping (satisfied by WindowManager). */
export interface TrustedScopeWorkspaceResolver {
  getWorkspaceForWindow?: (webContentsId: number) => string | null
}

export interface TrustedScopeTriple {
  accountId: AccountId
  productSpaceId: ProductSpaceId
  workspaceId: string
}

/**
 * Derives the trusted account+ProductSpace+Workspace triple from
 * Main-trusted state only: the Admin session account, the committed
 * ProductSpace fence bound to it, and the calling window's Workspace. The
 * renderer never names the scope — a forged scope for another
 * account/space/window cannot read or write partitioned state.
 *
 * Returns null for the genuinely signed-out local-account window (no
 * authenticated Admin session); throws `TAB_BROWSER_SCOPE_REQUIRED` for any
 * other incomplete scope (fence missing or bound to another account, missing
 * calling window or Workspace mapping). Exported so the payment center
 * (POO-259) derives its partition scope with the exact same logic instead of
 * duplicating it.
 */
export async function deriveTrustedScopeTriple(
  webContentsId: number | null | undefined,
  workspaceResolver: TrustedScopeWorkspaceResolver = {},
): Promise<TrustedScopeTriple | null> {
  const accountId = await resolveTrustedProductSpaceAccountId()
  if (!accountId) {
    // A genuinely signed-out local-account window: the legacy global store
    // is the only state this renderer ever owned.
    return null
  }
  // A signed-in window without a committed fence — contract-blocked, an
  // in-flight logout revoke, or startup before bootstrap — must never reach
  // the legacy fallback: the old Organization-era global list is not a
  // valid source for a ProductSpace renderer.
  const activeProductSpaceId = getRuntimeActiveProductSpace()
  if (!activeProductSpaceId || !isRuntimeFenceBoundToAccount(accountId)) {
    throw new Error('TAB_BROWSER_SCOPE_REQUIRED')
  }
  if (webContentsId == null) {
    throw new Error('TAB_BROWSER_SCOPE_REQUIRED')
  }
  const workspaceId = workspaceResolver.getWorkspaceForWindow?.(webContentsId)
  if (!workspaceId) {
    throw new Error('TAB_BROWSER_SCOPE_REQUIRED')
  }
  const trustedAccountId = AccountIdSchema.parse(accountId)
  const trustedSpaceId = ProductSpaceIdSchema.parse(activeProductSpaceId)
  return { accountId: trustedAccountId, productSpaceId: trustedSpaceId, workspaceId }
}

/**
 * Derives the installed-apps partition key from the trusted scope triple.
 * Returns null for the pre-ProductSpace local-account window (no committed
 * fence), which keeps the legacy global store.
 */
async function deriveTrustedTabBrowserScope(
  webContentsId: number | null | undefined,
  deps: TabBrowserDeps,
): Promise<string | null> {
  const triple = await deriveTrustedScopeTriple(webContentsId, deps.windowManager)
  if (!triple) return null
  return `${createProductSpaceContextKey(triple.accountId, triple.productSpaceId)}::${triple.workspaceId}`
}

/**
 * Installed tab-browser apps are account+ProductSpace+Workspace scoped. The
 * scope is always derived Main-side from trusted state; a ProductSpace
 * window can never fall back to (or write) the legacy global store, so a
 * personal-space app can never reappear after switching to an enterprise or
 * be planted into another account's partition.
 */
export function registerTabBrowserHandlers(server: RpcServer, deps: TabBrowserDeps = {}): void {
  server.handle(RPC_CHANNELS.tabBrowser.GET_APPS, async (ctx) => {
    const { loadStoredConfig } = await import('@polo-ai/shared/config/storage')
    const config = loadStoredConfig()
    const scope = await deriveTrustedTabBrowserScope(ctx.webContentsId, deps)
    if (scope === null) {
      return normalizeApps(config?.tabBrowser?.installedApps)
    }
    const scoped = config?.tabBrowser?.installedAppsByScope?.[scope]
    return normalizeApps(scoped ?? [])
  })

  server.handle(RPC_CHANNELS.tabBrowser.SAVE_APPS, async (ctx, apps: AppDefinition[]) => {
    const { updateStoredConfig } = await import('@polo-ai/shared/config/storage')
    const normalized = normalizeApps(apps)
    const scope = await deriveTrustedTabBrowserScope(ctx.webContentsId, deps)
    updateStoredConfig(config => {
      config.tabBrowser ??= { installedApps: [] }
      if (scope === null) {
        config.tabBrowser.installedApps = normalized
        return
      }
      const byScope = { ...(config.tabBrowser.installedAppsByScope ?? {}) }
      byScope[scope] = normalized
      config.tabBrowser.installedAppsByScope = byScope
    })
  })
}
