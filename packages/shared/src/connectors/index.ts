/**
 * POO-486 U0 — connectors module surface.
 *
 * RENDERER-SAFE barrel: only types + catalog (pure data). The node-only
 * instance storage rides the `@polo-ai/shared/connectors/storage` subpath —
 * keeping it out of this barrel means a renderer value-import of the catalog
 * can never pull `node:fs`/`config/paths` into the browser bundle (the
 * renderer build hard-fails on named imports from stubbed `node:path`).
 */
export {
  connectorInstanceKey,
  FOLDER_CONNECTOR_IDS,
  isFolderConnectorId,
  type ConnectionInstance,
  type ConnectorConnectFailureReason,
  type ConnectorId,
  type ConnectorInstancesChanged,
  type ConnectorScope,
  type ConnectorStatus,
  type DingtalkConnectFailureReason,
  type FolderConnectorId,
  type FolderConnectFailureReason,
  type WecomConnectFailureReason,
} from './types'
export {
  CONNECTOR_CATALOG,
  getConnectorCatalogEntry,
  isConnectorId,
  type ConnectorCatalogEntry,
  type ConnectorIconId,
} from './catalog'
