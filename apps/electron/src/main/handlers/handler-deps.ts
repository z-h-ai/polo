/**
 * HandlerDeps — dependency bag for all IPC handlers.
 *
 * Concrete Electron specialization of the generic server-core handler deps.
 */

import type { HandlerDeps as BaseHandlerDeps } from '@polo-ai/server-core/handlers'
import type { SessionManager } from '@polo-ai/server-core/sessions'
import type { WindowManager } from '../window-manager'
import type { BrowserPaneManager } from '../browser-pane-manager'
import type { BrowserAreaManager } from '../browser-area-manager'
import type { CanvasPopupManager } from '../canvas-popup-manager'
import type { OAuthFlowStore } from '@polo-ai/shared/auth'

export type HandlerDeps = BaseHandlerDeps<
  SessionManager,
  OAuthFlowStore,
  WindowManager,
  BrowserPaneManager,
  CanvasPopupManager
> & {
  /** POO-265 U2: the browser area truth (tabs, order, active tab, collapsed, recently-closed). */
  browserAreaManager?: BrowserAreaManager
}
