import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import { openAppTabAtom, openTabsAtom, activeTabIdAtom } from '../tab-browser'
import {
  BUILTIN_APP_DEFINITIONS,
  BUILTIN_APP_IDS,
  CONNECTOR_APP_ID,
  CONNECTOR_TAB_ID,
  PAYMENT_CENTER_TAB_ID,
  POLO_APP_ID,
  POLO_TAB_ID,
  projectTabId,
} from '../../../shared/tab-browser-types'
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
    // POO-678: the resident ids stay present, but the list is no longer pinned
    // to exactly two entries — POO-260 U-C11 added the `memory` builtin app
    // (home 记忆 tile). This test's contract is brain-library's absence (the
    // line below), not the full inventory.
    const ids = BUILTIN_APP_DEFINITIONS.map(app => app.id)
    expect(ids).toContain(POLO_APP_ID)
    expect(ids).toContain(CONNECTOR_APP_ID)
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
      // Review follow-up (HB-02 fixture breadth): a pre-POO-582 snapshot also
      // carries the resident builtins and a project tab — connector id
      // matches CONNECTOR_TAB (no url/isLoading: restore strips them), the
      // project tab rides the POO-205 §10 shape.
      { id: CONNECTOR_TAB_ID, appId: CONNECTOR_APP_ID, type: 'webapp' as const, title: '连接器' },
      {
        id: projectTabId('proj-1'),
        appId: projectTabId('proj-1'),
        type: 'project' as const,
        title: 'Alpha project',
        project: {
          projectId: 'proj-1',
          name: 'Alpha project',
          organizationProductSpaceId: 'space-1',
          myRole: 'owner' as const,
        },
      },
      { id: 'tab-keep', appId: 'acme', type: 'webapp' as const, title: 'Acme', url: 'https://acme.example' },
      {
        id: PAYMENT_CENTER_TAB_ID,
        appId: PAYMENT_CENTER_TAB_ID,
        type: 'webapp' as const,
        title: '积分与用量',
        paymentCenter: { accountId: 'acc-1', productSpaceId: 'space-1' },
      },
    ]
    const restored = restoreTabs(persisted, [{ id: 'acme', name: 'Acme', url: 'https://acme.example', type: 'webapp', createdAt: 0, order: 0 }])
    expect(restored.some(tab => tab.id === 'brain-library' || tab.appId === 'brain-library')).toBe(false)
    const kept = restored.find(tab => tab.id === 'tab-keep')
    expect(kept).toBeDefined()
    expect(kept?.url).toBe('https://acme.example')
    const connector = restored.find(tab => tab.id === CONNECTOR_TAB_ID)
    expect(connector?.type).toBe('webapp')
    expect(connector?.appId).toBe(CONNECTOR_APP_ID)
    const projectTab = restored.find(tab => tab.type === 'project')
    expect(projectTab?.project?.projectId).toBe('proj-1')
    const payment = restored.find(tab => tab.id === PAYMENT_CENTER_TAB_ID)
    expect(payment?.paymentCenter?.accountId).toBe('acc-1')
    // Order preserved verbatim (POLO_TAB is restore's no-polo prepend; only
    // the brain-library slot disappears).
    expect(restored.map(tab => tab.id)).toEqual([
      POLO_TAB_ID,
      CONNECTOR_TAB_ID,
      projectTabId('proj-1'),
      'tab-keep',
      PAYMENT_CENTER_TAB_ID,
    ])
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
