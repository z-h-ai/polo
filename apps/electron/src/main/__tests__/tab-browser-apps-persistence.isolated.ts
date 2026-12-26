/**
 * POO-539 回归钉 — the tab-browser launcher persistence projection
 * (normalizeApps) must keep the self-made app's Q13-A icon spec AND the
 * save idempotency sourceKey across the save → load round-trip. This exact
 * whitelist silently dropped both: POO-538's icon pick never survived a
 * restart, and POO-539's home merge key (本机份 ↔ 空间份 one-row merge)
 * would have died on the first relaunch. Run per-file:
 * `bun test ./apps/electron/src/main/__tests__/tab-browser-apps-persistence.isolated.ts`
 */
import { describe, expect, it } from 'bun:test'
import { normalizeApps } from '../handlers/tab-browser'

const base = {
  id: 'gen-ui-app-app-merge-1',
  name: '周报生成器',
  url: 'file:///tmp/x/data/genui-apps/app-merge-1/index.html',
  type: 'webapp' as const,
  createdAt: 1,
  order: 10,
}

describe('tab-browser launcher persistence projection (POO-539)', () => {
  it('keeps the icon spec and the sourceKey through the round-trip', () => {
    const result = normalizeApps([{
      ...base,
      icon: { glyph: 'ScrollText', palette: 6 },
      sourceKey: 'genui:sess-demo-1:app-merge-1',
    }])
    expect(result).toEqual([{
      ...base,
      iconUrl: undefined,
      icon: { glyph: 'ScrollText', palette: 6 },
      sourceKey: 'genui:sess-demo-1:app-merge-1',
    }])
  })

  it('drops a malformed icon spec and an out-of-bounds sourceKey (fail closed, never a broken entry)', () => {
    const result = normalizeApps([{
      ...base,
      icon: { glyph: 42, palette: 'no' },
      sourceKey: 'x'.repeat(257),
    }])
    expect(result[0]!.icon).toBeUndefined()
    expect(result[0]!.sourceKey).toBeUndefined()
  })

  it('still renders legacy rows that carry neither field', () => {
    const result = normalizeApps([base])
    expect(result[0]!.icon).toBeUndefined()
    expect(result[0]!.sourceKey).toBeUndefined()
    expect(result[0]!.id).toBe(base.id)
  })
})
