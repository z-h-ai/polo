import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import { openAppTabAtom, openTabsAtom, activeTabIdAtom } from '../tab-browser'
import { BUILTIN_APP_DEFINITIONS, BUILTIN_APP_IDS, POLO_APP_ID, CONNECTOR_APP_ID } from '../../../shared/tab-browser-types'
import { restoreTabs } from '../../context/TabShellContext'

/**
 * POO-582 (HB-01/02/03) — the brain library UI retired; the engine below it
 * untouched. Pure-atom level wiring assertions replacing the deleted
 * POO-562 BrainLibraryTab.wiring suite:
 *
 * - HB-01: no builtin app entry carries the `brain-library` id — the home
 *   directory / builtin list can never render the entry again.
 * - HB-02: a brain-library tab persisted by a pre-POO-582 snapshot is
 *   dropped SILENTLY on restore; every other tab keeps, no throw.
 * - HB-03: a stale open request for the old id / marker URL is a no-op —
 *   no tab, no activation, and the generic webapp path never points a
 *   webview at `polo://brain-library`.
 */

describe('POO-582 脑库入口下线：接线断言（HB-01/02/03）', () => {
  it('HB-01: 内置应用清单不存在 id 为 brain-library 的项', () => {
    expect(BUILTIN_APP_DEFINITIONS.map(app => app.id)).toEqual([POLO_APP_ID, CONNECTOR_APP_ID])
    expect(BUILTIN_APP_IDS.has('brain-library')).toBe(false)
    // The retired POO-562 row model (kind 'brain-library') is gone from
    // HomePage — asserted by source walkthrough + the residual-grep gate in
    // the POO-582 report (the row model is component-internal, not
    // unit-testable without mounting the whole page).
  })

  it('HB-02: restoreTabs 静默丢弃持久化的 brain-library 页签，其余页签原样保留、不抛错', () => {
    const persisted = [
      {
        id: 'brain-library',
        appId: 'brain-library',
        type: 'webapp' as const,
        title: '脑库',
        url: 'polo://brain-library',
        isLoading: false,
      },
      { id: 'tab-keep', appId: 'acme', type: 'webapp' as const, title: 'Acme', url: 'https://acme.example' },
    ]
    const restored = restoreTabs(persisted, [{ id: 'acme', name: 'Acme', url: 'https://acme.example', type: 'webapp', createdAt: 0, order: 0 }])
    expect(restored.some(tab => tab.id === 'brain-library' || tab.appId === 'brain-library')).toBe(false)
    const kept = restored.find(tab => tab.id === 'tab-keep')
    expect(kept).toBeDefined()
    expect(kept?.url).toBe('https://acme.example')
    // Either id shape from an old snapshot drops (appId-only variants too).
    const byAppId = restoreTabs([{ id: 'tab-legacy', appId: 'brain-library', type: 'webapp' as const, title: '脑库' }], [])
    expect(byAppId.some(tab => tab.appId === 'brain-library')).toBe(false)
    // A POLO tab in the same snapshot keeps restore honest (no throw).
    expect(restoreTabs([{ id: 'polo-ai-tab', appId: 'polo-ai', type: 'polo' as const, title: 'Polo 助手' }], [])[0]?.id).toBe('polo-ai-tab')
  })

  it('HB-03: 对旧 id / polo://brain-library 的打开请求是 no-op——不开页签、不激活、不白屏', () => {
    const store = createStore()
    const legacyDef = { id: 'brain-library', name: '脑库', url: 'polo://brain-library', type: 'builtin' as const, createdAt: 0, order: 2 }

    store.set(openAppTabAtom, legacyDef)
    expect(store.get(openTabsAtom).some(tab => tab.appId === 'brain-library' || tab.url === 'polo://brain-library')).toBe(false)
    expect(store.get(activeTabIdAtom)).not.toBe('brain-library')

    // Marker URL alone (id mangled by a stale snapshot) also no-ops: the
    // open tab list keeps only its initial Polo tab and focus never moves.
    store.set(openAppTabAtom, { ...legacyDef, id: 'brain-library-legacy' })
    expect(store.get(openTabsAtom).map(tab => tab.appId)).toEqual(['polo-ai'])
    expect(store.get(activeTabIdAtom)).not.toBe('brain-library-legacy')
  })
})
