import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import {
  activeTabIdAtom,
  openAppTabAtom,
  openBrainLibraryTabAtom,
  openTabsAtom,
} from '@/atoms/tab-browser'
import {
  BUILTIN_APP_DEFINITIONS,
  BRAIN_LIBRARY_APP_DEFINITION,
  BRAIN_LIBRARY_APP_ID,
  BRAIN_LIBRARY_TAB,
  BRAIN_LIBRARY_TAB_ID,
  CONNECTOR_APP_ID,
  POLO_APP_ID,
} from '../../../../shared/tab-browser-types'
import { restoreTabs } from '@/context/TabShellContext'

/**
 * POO-562 (脑库卡 G) — the brain library TAB wiring (单例打开聚焦 / 重启保留 /
 * 第三内置位), pure-atom level:
 *
 * - openBrainLibraryTabAtom: one singleton tab (constant id), re-open
 *   focuses instead of stacking a duplicate.
 * - openAppTabAtom(BRAIN_LIBRARY_APP_DEFINITION) delegates to the same
 *   singleton (the marker URL never rides the generic webapp path).
 * - BUILTIN_APP_DEFINITIONS: third position, after the connector (Plan §3);
 *   marker URL `polo://brain-library`; membership in BUILTIN_APP_IDS keeps
 *   normalizeInstalledApps from restoring a fake webapp entry.
 * - restoreTabs: the tab survives a restart (随 connector) and the marker
 *   URL / isLoading are stripped on restore (stripEmbeddedTabEphemeralState).
 */

describe('POO-562 脑库单例页签：打开聚焦、第三内置位', () => {
  it('openBrainLibraryTabAtom：首次打开新增并激活；再次打开只聚焦不堆叠', () => {
    const store = createStore()

    store.set(openBrainLibraryTabAtom)
    expect(store.get(openTabsAtom).filter(tab => tab.id === BRAIN_LIBRARY_TAB_ID)).toHaveLength(1)
    expect(store.get(activeTabIdAtom)).toBe(BRAIN_LIBRARY_TAB_ID)

    store.set(activeTabIdAtom, 'home')
    store.set(openBrainLibraryTabAtom)
    expect(store.get(openTabsAtom).filter(tab => tab.id === BRAIN_LIBRARY_TAB_ID)).toHaveLength(1)
    expect(store.get(activeTabIdAtom)).toBe(BRAIN_LIBRARY_TAB_ID)
  })

  it('openAppTabAtom（内置定义）委托同一单例——marker URL 不走通用 webapp 路径', () => {
    const store = createStore()
    store.set(openAppTabAtom, BRAIN_LIBRARY_APP_DEFINITION)

    expect(store.get(openTabsAtom).filter(tab => tab.id === BRAIN_LIBRARY_TAB_ID)).toHaveLength(1)
    const tab = store.get(openTabsAtom).find(tab => tab.id === BRAIN_LIBRARY_TAB_ID)
    expect(tab?.url).toBeUndefined()
    expect(store.get(activeTabIdAtom)).toBe(BRAIN_LIBRARY_TAB_ID)
  })

  it('BUILTIN_APP_DEFINITIONS 第三位（连接器之后），marker URL 与常量 id 成对', () => {
    expect(BUILTIN_APP_DEFINITIONS.map(app => app.id)).toEqual([
      POLO_APP_ID,
      CONNECTOR_APP_ID,
      BRAIN_LIBRARY_APP_ID,
    ])
    expect(BRAIN_LIBRARY_APP_DEFINITION.url).toBe('polo://brain-library')
    expect(BRAIN_LIBRARY_APP_DEFINITION.type).toBe('builtin')
    expect(BRAIN_LIBRARY_TAB.id).toBe(BRAIN_LIBRARY_TAB_ID)
    expect(BRAIN_LIBRARY_TAB.type).toBe('webapp')
  })

  it('重启保留：restoreTabs 保留脑库页签并剥离 marker URL / isLoading', () => {
    const persisted = {
      id: BRAIN_LIBRARY_TAB_ID,
      appId: BRAIN_LIBRARY_APP_ID,
      type: 'webapp' as const,
      title: '脑库',
      url: 'polo://brain-library',
      isLoading: true,
    }
    const restored = restoreTabs([persisted], [])
    const tab = restored.find(entry => entry.id === BRAIN_LIBRARY_TAB_ID)
    expect(tab).toBeDefined()
    expect(tab?.url).toBeUndefined()
    expect(tab?.isLoading).toBeUndefined()
    // 伪造的 webapp 条目（appId 冒充）没有 installed-app 记录，照旧被丢弃：
    // 只有常量 id 的单例页签走保留分支。
    const fake = { id: 'tab-fake', appId: BRAIN_LIBRARY_APP_ID, type: 'webapp' as const, title: 'x', url: 'polo://brain-library' }
    expect(restoreTabs([fake], []).some(entry => entry.id === 'tab-fake')).toBe(false)
  })
})
