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
// POO-612 (C5a): sub-agents settings RPC (LOCAL_ONLY — device-level store).
import { registerSubAgentsHandlers } from './sub-agents'
import { registerConnectorHandlers } from './connectors'
// POO-516 V2: first-run SETUP + 首次认识 handlers (LOCAL_ONLY; insight:start
// is the V2 placeholder until V13 lands the engine).
import { registerFirstRunHandlers, HANDLED_CHANNELS as FIRST_RUN_HANDLED_CHANNELS } from './first-run'
// POO-260 U-C11: the personal-memory manage page family (LOCAL_ONLY).
import { registerMemoryHandlers, HANDLED_CHANNELS as MEMORY_HANDLED_CHANNELS } from './memory'
// POO-514 V8: the session menu's pin/unpin/list handlers.
import { registerFrontDeskHandlers } from './front-desk'
import { registerGenUiHandlers } from './genui'
import { registerLocalAppHandlers } from './local-apps'
import { registerSupportGuiHandlers } from './support'
// POO-672 (C5): the connector lifecycle capability executors register into
// the C1 capability registry from HERE — deps is this function's own deps
// (patch 09: no second deps source).
import { registerMainCapabilityExecutors } from '../external-access'

// POO-516 V2: re-export for the registration coverage tests — importing the
// module directly from the tests hangs bun's module graph in the
// registration.test.ts context (the ../index path is proven fine there).
export { FIRST_RUN_HANDLED_CHANNELS }
export { MEMORY_HANDLED_CHANNELS }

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
  // POO-612 (C5a): sub-agents settings RPC (LOCAL_ONLY — device-level store;
  // logged-out windows read/write freely, the only write gate is offline
  // read-only).
  registerSubAgentsHandlers(server)
  // POO-486 U0: connector market instance handlers (LOCAL_ONLY).
  registerConnectorHandlers(server, deps)
  // POO-516 V2: first-run SETUP + 首次认识 handlers (LOCAL_ONLY).
  registerFirstRunHandlers(server, deps)
  // POO-260 U-C11: the personal-memory manage page family (LOCAL_ONLY).
  registerMemoryHandlers(server, deps)
  // POO-514 V8: 钉住/解除钉住 handlers.
  registerFrontDeskHandlers(server, deps)
  registerGenUiHandlers(server, deps)
  registerLocalAppHandlers(server, deps)
  registerSupportGuiHandlers(server, deps)
}

export function registerAllRpcHandlers(server: RpcServer, deps: HandlerDeps, serverCtx?: ServerHandlerContext): void {
  registerCoreRpcHandlers(server, deps, serverCtx)
  registerGuiRpcHandlers(server, deps)
  // POO-672 (C5): connector lifecycle capability executors (idempotent).
  registerMainCapabilityExecutors(server, deps)
}
