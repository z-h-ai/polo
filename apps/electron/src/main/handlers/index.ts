import type { HandlerDeps } from './handler-deps'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { registerCoreRpcHandlers, type ServerHandlerContext } from '@polo-ai/server-core/handlers/rpc'
export { registerCoreRpcHandlers }

// GUI-only handlers remain local (Electron-specific imports)
import { registerSystemGuiHandlers } from './system'
import { registerWorkspaceGuiHandlers } from './workspace'
import { registerBrowserHandlers } from './browser'
import { registerBrowserAreaHandlers } from './browser-area'
import { registerCanvasPaneHandlers } from './canvas'
import { registerSettingsGuiHandlers } from './settings'
import { registerTabBrowserHandlers } from './tab-browser'
import { registerPaymentCenterHandlers } from './payment-center'
import { registerBrainLibraryHandlers } from './brain-library'
import { registerConnectorHandlers } from './connectors'
import { registerGenUiHandlers } from './genui'
import { registerLocalAppHandlers } from './local-apps'
import { registerSupportGuiHandlers } from './support'

export function registerGuiRpcHandlers(server: RpcServer, deps: HandlerDeps): void {
  registerSystemGuiHandlers(server, deps)
  registerWorkspaceGuiHandlers(server, deps)
  registerBrowserHandlers(server, deps)
  // POO-265 U2: browser area surface. Later units append here (U5 canvas,
  // U6 popout, U8 files — Plan decision C).
  registerBrowserAreaHandlers(server, deps)
  registerCanvasPaneHandlers(server, deps)
  registerSettingsGuiHandlers(server, deps)
  registerTabBrowserHandlers(server, deps)
  registerPaymentCenterHandlers(server, deps)
  // POO-561: brain library management RPC (LOCAL_ONLY — device-local store).
  registerBrainLibraryHandlers(server, deps)
  // POO-486 U0: connector market instance handlers (LOCAL_ONLY).
  registerConnectorHandlers(server, deps)
  registerGenUiHandlers(server, deps)
  registerLocalAppHandlers(server, deps)
  registerSupportGuiHandlers(server, deps)
}

export function registerAllRpcHandlers(server: RpcServer, deps: HandlerDeps, serverCtx?: ServerHandlerContext): void {
  registerCoreRpcHandlers(server, deps, serverCtx)
  registerGuiRpcHandlers(server, deps)
}
