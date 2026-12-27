import { describe, expect, it } from 'bun:test'
import enLocale from '../../i18n/locales/en.json'
import zhLocale from '../../i18n/locales/zh-Hans.json'
import { CONNECTOR_CATALOG, getConnectorCatalogEntry, isConnectorId } from '../catalog'
import { RECOMMENDED_CONNECTOR_IDS } from '../packages'
import { connectorInstanceKey, type ConnectorId } from '../types'

/** The imported locale JSON has a literal key type; the catalog keys are dynamic. */
const en = enLocale as Record<string, string>
const zh = zhLocale as Record<string, string>

/** POO-486 U0 — the built-in catalog is the market picture's data source. */
describe('connector catalog', () => {
  const EXPECTED_IDS: ConnectorId[] = [
    'feishu',
    'wecom',
    'wechat',
    'dingtalk',
  ]

  it('lists exactly the four built-in bundles in connectors-page order (定案页序)', () => {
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

  it('derives 1:1 from the packages and carries NO administrator small-print (POO-512)', () => {
    for (const entry of CONNECTOR_CATALOG) {
      expect('adminNoteKey' in entry).toBe(false)
    }
    // The card small-print keys are gone from every locale too.
    expect(en['connector.bundle.dingtalk.adminNote']).toBeUndefined()
    expect(en['connector.bundle.wecom.adminNote']).toBeUndefined()
    expect(zh['connector.bundle.dingtalk.adminNote']).toBeUndefined()
    expect(zh['connector.bundle.wecom.adminNote']).toBeUndefined()
  })

  it('guards foreign ids for the RPC boundary', () => {
    expect(isConnectorId('feishu')).toBe(true)
    expect(isConnectorId('not-a-connector')).toBe(false)
    expect(getConnectorCatalogEntry('feishu')?.id).toBe('feishu')
    expect(getConnectorCatalogEntry('nope')).toBeUndefined()
  })

  it('recommends exactly the four built-in bundles (POO-512 PAGE-07)', () => {
    expect(RECOMMENDED_CONNECTOR_IDS).toEqual(['feishu', 'wecom', 'wechat', 'dingtalk'])
    expect(new Set(RECOMMENDED_CONNECTOR_IDS).size).toBe(RECOMMENDED_CONNECTOR_IDS.length)
    expect([...RECOMMENDED_CONNECTOR_IDS].sort()).toEqual([...EXPECTED_IDS].sort())
  })

  it('keeps the instance key shape stable', () => {
    expect(connectorInstanceKey('a', 's', 'feishu')).toBe('a::s::feishu')
  })
})
