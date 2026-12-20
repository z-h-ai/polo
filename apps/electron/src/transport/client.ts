/**
 * Re-export WsRpcClient from @polo-ai/server-core.
 *
 * The implementation was extracted to server-core so any package
 * (subprocesses, services, bridges) can use it without depending
 * on the Electron app layer. All existing imports continue to work.
 *
 * POO-422 (rule 02): the re-export points at the CONCRETE client module, not
 * the `@polo-ai/server-core/transport` barrel — the barrel also exports
 * server.ts (ws + node:http/https/tls chains), which the preload bundle must
 * not drag in just to reach WsRpcClient.
 */
export {
  WsRpcClient,
  type WsRpcClientOptions,
  type TransportMode,
  type TransportConnectionStatus,
  type TransportConnectionErrorKind,
  type TransportConnectionError,
  type TransportCloseInfo,
  type TransportConnectionState,
} from '@polo-ai/server-core/transport/client'
