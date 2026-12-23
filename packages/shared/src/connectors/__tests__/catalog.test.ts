import { describe, expect, it } from 'bun:test'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh-Hans.json'
import { CONNECTOR_CATALOG, getConnectorCatalogEntry, isConnectorId } from '../catalog'
import { connectorInstanceKey, type ConnectorId } from '../types'

/** The imported locale JSON has a literal key type; the catalog keys are dynamic. */
const en = enLocale as Record<string, string>
const zh = zhLocale as Record<string, string>

/** POO-486 U0 — the built-in catalog is the market picture's data source. */
describe('connector catalog', () => {
  const EXPECTED_IDS: ConnectorId[] = [
    'feishu',
    'dingtalk',
    'wecom',
    'wechat',
    'folder-downloads',
    'folder-desktop',
    'folder-documents',
    'folder-custom',
  ]

  it('lists exactly the eight built-in bundles in market-grid order', () => {
    expect(CONNECTOR_CATALOG.map(entry => entry.id)).toEqual(EXPECTED_IDS)
  })

  it('has unique ids, an icon and i18n keys per entry', () => {
    const ids = new Set<string>()
    for (const entry of CONNECTOR_CATALOG) {
      expect(ids.has(entry.id)).toBe(false)
      ids.add(entry.id)
      expect(entry.icon).toBe(entry.id)
      expect(en[entry.nameKey]).toBeTypeOf('string')
      expect(en[entry.taglineKey]).toBeTypeOf('string')
      expect(zh[entry.nameKey]).toBeTypeOf('string')
      expect(zh[entry.taglineKey]).toBeTypeOf('string')
    }
  })

  it('carries the administrator small-print only where the picture has it', () => {
    const withAdminNote = CONNECTOR_CATALOG.filter(entry => entry.adminNoteKey).map(entry => entry.id)
    expect(withAdminNote).toEqual(['dingtalk', 'wecom'])
    for (const entry of CONNECTOR_CATALOG) {
      if (!entry.adminNoteKey) continue
      expect(en[entry.adminNoteKey]).toBeTypeOf('string')
      expect(zh[entry.adminNoteKey]).toBeTypeOf('string')
    }
  })

  it('guards foreign ids for the RPC boundary', () => {
    expect(isConnectorId('feishu')).toBe(true)
    expect(isConnectorId('not-a-connector')).toBe(false)
    expect(getConnectorCatalogEntry('feishu')?.id).toBe('feishu')
    expect(getConnectorCatalogEntry('nope')).toBeUndefined()
  })

  it('keeps the instance key shape stable', () => {
    expect(connectorInstanceKey('a', 's', 'feishu')).toBe('a::s::feishu')
  })
})
