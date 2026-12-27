/**
 * POO-486 U0 — the built-in connector bundle catalog.
 *
 * POO-512 (U2): the catalog is DERIVED from the connector packages
 * (packages.ts) — the packages own the per-bundle truth (card copy keys,
 * capabilities, auth flow, components); the catalog keeps only the card
 * name-plate fields the renderer market grid and the RPC id guard need.
 * Data-only (renderer-safe): no copy strings, only i18n key references
 * resolved at render time (never call i18n.t at module level). The
 * administrator small-print (adminNoteKey) is GONE — POO-512 removes the
 * card small-print entirely (the DingTalk admin note now lives inside the
 * connect flow only).
 *
 * The array order IS the connectors-page order (定案页序): feishu / wecom /
 * wechat / dingtalk — inherited from CONNECTOR_PACKAGES' declaration order.
 */

import { CONNECTOR_PACKAGES } from './packages'
import type { ConnectorId } from './types'

/** Icon identifier rendered by the market UI (brand marks / lucide glyphs). */
export type ConnectorIconId = ConnectorId

export interface ConnectorCatalogEntry {
  id: ConnectorId
  /** i18n key of the display name (e.g. connector.bundle.feishu.name). */
  nameKey: string
  /** i18n key of the one-line value proposition. */
  taglineKey: string
  /** Icon identifier; the UI maps it to the brand mark or a lucide glyph. */
  icon: ConnectorIconId
}

/**
 * The four built-in cloud bundles in connectors-page order (定案页序):
 * 飞书 / 企业微信 / 微信 / 钉钉. Derived 1:1 from CONNECTOR_PACKAGES so the
 * page and the packages can never disagree.
 */
export const CONNECTOR_CATALOG: readonly ConnectorCatalogEntry[] = CONNECTOR_PACKAGES.map(pkg => ({
  id: pkg.id,
  nameKey: pkg.nameKey,
  taglineKey: pkg.taglineKey,
  icon: pkg.icon,
}))

const CATALOG_BY_ID = new Map<string, ConnectorCatalogEntry>(
  CONNECTOR_CATALOG.map(entry => [entry.id, entry]),
)

/** Catalog entry for a connector id, or undefined for a foreign id. */
export function getConnectorCatalogEntry(id: string): ConnectorCatalogEntry | undefined {
  return CATALOG_BY_ID.get(id)
}

/** True when the id names one of the four built-in bundles. */
export function isConnectorId(id: string): id is ConnectorId {
  return CATALOG_BY_ID.has(id)
}
