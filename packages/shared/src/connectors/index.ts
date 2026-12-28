/**
 * POO-486 U0 — connectors module surface.
 *
 * RENDERER-SAFE barrel: only types + catalog + package declarations (pure
 * data). The node-only instance storage rides the
 * `@polo-ai/shared/connectors/storage` subpath — keeping it out of this
 * barrel means a renderer value-import of the catalog can never pull
 * `node:fs`/`config/paths` into the browser bundle (the renderer build
 * hard-fails on named imports from stubbed `node:path`).
 */
export {
  connectorInstanceKey,
  type ConnectionInstance,
  type ConnectorConnectFailureReason,
  type ConnectorFailureDetail,
  type ConnectorId,
  type ConnectorInstancesChanged,
  type ConnectorMessagingFailureReason,
  type ConnectorMessagingState,
  type ConnectorOwner,
  type ConnectorScope,
  type ConnectorStatus,
  type DingtalkConnectFailureReason,
  type WecomConnectFailureReason,
} from './types'
export {
  CONNECTOR_CATALOG,
  getConnectorCatalogEntry,
  isConnectorId,
  type ConnectorCatalogEntry,
  type ConnectorIconId,
} from './catalog'
export {
  getConnectorPackage,
  type ConnectorAuthFlow,
  type ConnectorMessagingComponent,
  type ConnectorPackage,
} from './package'
export { CONNECTOR_PACKAGES, RECOMMENDED_CONNECTOR_IDS } from './packages'
