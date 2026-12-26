/**
 * POO-486 U0 — the built-in connector bundle catalog.
 *
 * The catalog is DATA ONLY (renderer-safe): ids, icon identifiers and i18n
 * key references. Copy lives in the locale files under `connector.*` and is
 * resolved at render time (never call i18n.t at module level). The zh-Hans
 * wording is the user-confirmed market picture (定案画面 market.png).
 */

import type { ConnectorId } from './types'

/** Icon identifier rendered by the market UI (brand marks / lucide glyphs). */
export type ConnectorIconId = ConnectorId

export interface ConnectorCatalogEntry {
  id: ConnectorId
  /** i18n key of the display name (e.g. connector.bundle.feishu.name). */
  nameKey: string
  /** i18n key of the one-line value proposition. */
  taglineKey: string
  /** Optional administrator small-print (dingtalk/wecom), i18n key. */
  adminNoteKey?: string
  /** Icon identifier; the UI maps it to the brand mark or a lucide glyph. */
  icon: ConnectorIconId
}

/**
 * The four built-in cloud bundles, in market-grid order (two columns,
 * row-major, exactly the confirmed picture): 飞书 / 钉钉 · 企业微信 / 微信.
 */
export const CONNECTOR_CATALOG: readonly ConnectorCatalogEntry[] = [
  {
    id: 'feishu',
    nameKey: 'connector.bundle.feishu.name',
    taglineKey: 'connector.bundle.feishu.tagline',
    icon: 'feishu',
  },
  {
    id: 'dingtalk',
    nameKey: 'connector.bundle.dingtalk.name',
    taglineKey: 'connector.bundle.dingtalk.tagline',
    adminNoteKey: 'connector.bundle.dingtalk.adminNote',
    icon: 'dingtalk',
  },
  {
    id: 'wecom',
    nameKey: 'connector.bundle.wecom.name',
    taglineKey: 'connector.bundle.wecom.tagline',
    adminNoteKey: 'connector.bundle.wecom.adminNote',
    icon: 'wecom',
  },
  {
    id: 'wechat',
    nameKey: 'connector.bundle.wechat.name',
    taglineKey: 'connector.bundle.wechat.tagline',
    icon: 'wechat',
  },
] as const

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
