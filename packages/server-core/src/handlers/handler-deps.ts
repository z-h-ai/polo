import type { PlatformServices } from '../runtime/platform'
import type { ISessionManager } from './session-manager-interface'
import type { IOAuthFlowStore } from './oauth-flow-store-interface'
import type { IBrowserPaneManager } from './browser-pane-manager-interface'
import type { ICanvasPopupManager } from './canvas-popup-manager-interface'
import type { IWindowManager } from './window-manager-interface'
import type { IMessagingGatewayRegistry } from './messaging-registry-interface'
import type { SessionStorage } from '@polo-ai/shared/sessions'

export interface SessionFileWatcher {
  close(): void
}

export type SessionFileWatchFactory = (
  path: string,
  options: { recursive: boolean },
  listener: (
    eventType: string,
    filename: string | Buffer | null,
  ) => void,
) => SessionFileWatcher

/**
 * Generic handler dependency bag.
 * Concrete hosts specialize these generics to their runtime implementations.
 *
 * TSessionManager defaults to ISessionManager, TOAuthFlowStore
 * defaults to IOAuthFlowStore, TWindowManager defaults to IWindowManager,
 * and TBrowserPaneManager defaults to IBrowserPaneManager so core handlers
 * get typed access without specialization.  Electron narrows all to their
 * concrete implementations.
 */
export interface HandlerDeps<
  TSessionManager extends ISessionManager = ISessionManager,
  TOAuthFlowStore extends IOAuthFlowStore = IOAuthFlowStore,
  TWindowManager extends IWindowManager = IWindowManager,
  TBrowserPaneManager extends IBrowserPaneManager = IBrowserPaneManager,
  TCanvasPopupManager extends ICanvasPopupManager = ICanvasPopupManager,
> {
  sessionManager: TSessionManager
  /** Runtime-owned path resolver for every session artifact. */
  sessionStorage?: SessionStorage
  /** Enabled only by the running desktop host, never by a renderer. */
  desktopManagedCli?: boolean
  platform: PlatformServices
  windowManager?: TWindowManager
  browserPaneManager?: TBrowserPaneManager
  /** POO-135 验收修复 (SB-CANVAS-OUT): the canvas popup window host. */
  canvasPopupManager?: TCanvasPopupManager
  oauthFlowStore: TOAuthFlowStore
  messagingRegistry?: IMessagingGatewayRegistry
  /**
   * Host/test seam for session directory notifications. Production defaults
   * to node:fs watch; tests inject an event-controlled watcher so assertions
   * synchronize on phases instead of wall-clock filesystem delivery.
   */
  sessionFileWatchFactory?: SessionFileWatchFactory
  /** Durable local Creator App publication store; tests may inject an isolated root. */
  creatorAppPublicationRoot?: string
  /**
   * Durable managed-skill enablement store root (POO-106 S1); the desktop host
   * injects its userData dir, headless hosts and tests fall back to CONFIG_DIR.
   */
  managedSkillsRoot?: string
  /**
   * POO-449 (U10): the legacy Office converter's product directory
   * (`legacy-office-converted/` under the desktop's userData dir). Headless
   * hosts and tests fall back to CONFIG_DIR. The renderer never names this
   * directory — products land here and nowhere else.
   */
  legacyOfficeConvertedRoot?: string
  /**
   * Host-owned session-ending hook invoked inside the trusted transition lock.
   * It must synchronously fence new and in-flight lifecycle result commits,
   * then return the promise for slow stop/cancel cleanup. The promise is awaited
   * outside the lock and before credentials are deleted.
   */
  onAdminSessionEnding?: (accountId: string) => Promise<void>
  /**
   * Re-enables host lifecycle operations only after a fresh trusted login has
   * completed any prior account cleanup.
   */
  onAdminSessionStarted?: (accountId: string) => Promise<void> | void
  /**
   * Host-owned organization authorization fence. Invocation must synchronously
   * invalidate in-flight lifecycle commits before returning the slow
   * organization-scoped stop/cancel cleanup promise.
   */
  onAdminCatalogScopeDenied?: (
    accountId: string,
    organizationId: string,
  ) => Promise<void>
  /**
   * Host-owned app authorization fence. Invocation must synchronously deny
   * exactly these full Catalog scopes, including remote URL Apps, before
   * returning the slow local-runtime stop/cancel cleanup promise.
   */
  onAdminCatalogAppsWithdrawn?: (
    accountId: string,
    organizationId: string,
    catalogAppIds: readonly string[],
  ) => Promise<void>
  /**
   * Releases exact App deny gates only after a successful Catalog cache commit
   * explicitly includes those Apps again.
   */
  onAdminCatalogAppsAuthorized?: (
    accountId: string,
    organizationId: string,
    catalogAppIds: readonly string[],
  ) => void
  /**
   * Returns Catalog business ids that still have local installation or
   * runtime data and therefore must survive withdrawn tombstone pruning.
   */
  getRetainedCatalogAppIds?: (
    accountId: string,
    organizationId: string,
  ) => Promise<ReadonlySet<string>>
  /**
   * POO-253: optional native Save dialog hook wired by the Electron main host
   * so LOCAL_ONLY export handlers (e.g. pskill:export / pskill:exportAll) can
   * let the user pick a destination path without exposing disk writes directly.
   */
  showSaveDialog?: (options: {
    defaultFileName: string
    filters?: Array<{ name: string; extensions: string[] }>
    webContentsId?: number | null
  }) => Promise<string | null>
}
