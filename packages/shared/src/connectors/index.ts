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
  type AnyConnectorId,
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
export {
  connectorKind,
  getToolConnectorPackage,
  isAnyConnectorId,
  isMessagingConnectorId,
  isToolConnectorId,
  LISTED_TOOL_CONNECTOR_PACKAGES,
  materializeRequest,
  TOOL_CONNECTOR_ICON_IDS,
  TOOL_CONNECTOR_OAUTH_TOKEN_FIELD,
  TOOL_CONNECTOR_PACKAGES,
  type ToolConnectorAuth,
  type ToolConnectorCredentialValues,
  type ToolConnectorEndpoint,
  type ToolConnectorField,
  type ToolConnectorId,
  type ToolConnectorInjection,
  type ToolConnectorIconId,
  type ToolConnectorOAuthProbe,
  type ToolConnectorPackage,
  type ToolConnectorRequest,
  type ToolConnectorTrustOrigin,
  type ToolConnectorValidationError,
  validateToolConnectorPackage,
} from './tool-package'
export {
  TOOL_CONNECTOR_I18N_KEYS,
  TOOL_CONNECTOR_UI_I18N_KEYS,
  toolConnectorPackageI18nKeys,
} from './tool-package-i18n-keys'
