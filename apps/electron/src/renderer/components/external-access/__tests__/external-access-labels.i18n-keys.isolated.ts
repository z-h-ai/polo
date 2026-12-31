import {
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n, SUPPORTED_LANGUAGE_CODES } from '@polo-ai/shared/i18n'
import type { AuditLine, PairRecord } from '@polo-ai/shared/protocol'

// POO-670 C3 — the external-access literal key maps walk t(variable), which
// `lint:i18n:coverage` cannot see; this suite walks every DISTINCT key each
// map emits over an exhaustive input sweep and pins its presence in EVERY
// locale bundle with hasOwn (no fallback-lng false green) — the sub-agents
// page's posture (审查 R7). Nothing renders; nothing touches electronAPI.

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const { pairStatusKey, auditOutcomeKey, sourceLabelKey } = await import('../labels')

// Exhaustive sweeps over each closed union (satisfies-pinned: an expanded
// union that outgrows these lists fails to compile here).
const PAIR_STATUSES = [
  'pending', 'approved', 'denied', 'revoked', 'expired',
] as const satisfies readonly PairRecord['status'][]

const AUDIT_OUTCOMES = [
  'allowed', 'denied', 'confirm_approved', 'confirm_denied',
  'confirm_timeout', 'confirm_unavailable', 'failed',
] as const satisfies readonly AuditLine['outcome'][]

const SOURCES = [
  'cli-direct', 'cli-turn', 'chat',
] as const satisfies readonly AuditLine['source'][]

const statusKeys = PAIR_STATUSES.map(pairStatusKey)
const outcomeKeys = AUDIT_OUTCOMES.map(auditOutcomeKey)
const sourceKeys = SOURCES.map(sourceLabelKey)

// The page/overlay literal keys the coverage gate already pins are repeated
// here ONLY as a drift guard on the shared families this feature owns.
const FAMILY_PREFIXES = ['settings.externalAccess.', 'externalAccess.pair.', 'externalAccess.confirm.', 'externalAccess.audit.', 'externalAccess.source.']

describe('external-access labels — per-locale key existence (审查 R7 posture)', () => {
  it('each mapping sweep yields the expected number of DISTINCT keys (drift guard)', () => {
    expect(new Set(statusKeys).size).toBe(5)
    expect(new Set(outcomeKeys).size).toBe(7)
    expect(new Set(sourceKeys).size).toBe(3)
  })

  it('every mapping key exists in EVERY supported locale bundle', () => {
    const allKeys = [...new Set([...statusKeys, ...outcomeKeys, ...sourceKeys])]
    expect(allKeys).toHaveLength(5 + 7 + 3)
    for (const lng of SUPPORTED_LANGUAGE_CODES) {
      const bundle = i18n.getResourceBundle(lng, 'translation') as Record<string, string> | undefined
      expect(bundle).toBeTruthy()
      for (const key of allKeys) {
        expect(Object.hasOwn(bundle!, key)).toBe(true)
      }
      // Every key this feature owns sits in one of the C3 families — a key
      // leaking into C0's error/capability families shows up here.
      for (const key of allKeys) {
        expect(FAMILY_PREFIXES.some(prefix => key.startsWith(prefix))).toBe(true)
      }
    }
  })

  it('the C0-owned families are NOT redefined by C3 keys (no duplicate key families)', () => {
    for (const lng of SUPPORTED_LANGUAGE_CODES) {
      const bundle = i18n.getResourceBundle(lng, 'translation') as Record<string, string>
      // error.* and capability.* come from C0 — their count is exactly the
      // contract's 16 + 34; the C3 families never emit into them.
      const errorKeys = Object.keys(bundle).filter(key => key.startsWith('externalAccess.error.'))
      expect(errorKeys).toHaveLength(16)
    }
  })
})
