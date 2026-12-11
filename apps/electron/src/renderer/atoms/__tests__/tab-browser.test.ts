import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import {
  activeTabIdAtom,
  closeTabAtom,
  committedSpaceKindAtom,
  openAdminConsoleTabAtom,
  openAppTabAtom,
  openPaymentCenterTabAtom,
  openProjectTabAtom,
  openTabsAtom,
  updateProjectTabSnapshotAtom,
  visibleTabsAtom,
} from '../tab-browser'
import {
  ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID,
  ADMIN_CONSOLE_CREATOR_TAB_ID,
  ADMIN_CONSOLE_ENTERPRISE_TAB_ID,
  HOME_TAB_ID,
  PAYMENT_CENTER_TAB_ID,
  POLO_TAB_ID,
  projectTabId,
} from '../../../shared/tab-browser-types'
import type { AppDefinition } from '../../../shared/tab-browser-types'

const app: AppDefinition = {
  id: 'organization:org-1:app-1',
  name: 'Knowledge base',
  url: 'http://127.0.0.1:3210',
  type: 'webapp',
  createdAt: 0,
  order: 1,
}

const project = {
  projectId: 'proj-1',
  name: 'Alpha project',
  organizationEnterpriseId: 'ent-1',
  organizationProductSpaceId: 'space-1',
  myRole: 'owner' as const,
}

describe('tab browser app activation', () => {
  it('activates an existing app tab instead of spawning a duplicate process view', () => {
    const store = createStore()

    store.set(openAppTabAtom, app)
    const firstTab = store.get(openTabsAtom).find(tab => tab.appId === app.id)
    expect(firstTab).toBeDefined()

    store.set(activeTabIdAtom, 'home')
    store.set(openAppTabAtom, { ...app, url: 'http://127.0.0.1:9876' })

    expect(store.get(openTabsAtom).filter(tab => tab.appId === app.id)).toHaveLength(1)
    expect(store.get(activeTabIdAtom)).toBe(firstTab!.id)
    expect(store.get(openTabsAtom).find(tab => tab.appId === app.id)?.url)
      .toBe('http://127.0.0.1:9876')
  })
})

// POO-104: the assistant tab is a permanent entry. Closing it must be a no-op
// in every activation state — it must never yank focus to Home, never remove
// the tab, and never disturb the currently active app tab.
describe('tab browser assistant close protection (POO-104)', () => {
  it('keeps the assistant tab active when a close request targets it', () => {
    const store = createStore()
    store.set(openAppTabAtom, app)
    store.set(activeTabIdAtom, POLO_TAB_ID)

    store.set(closeTabAtom, POLO_TAB_ID)

    expect(store.get(activeTabIdAtom)).toBe(POLO_TAB_ID)
    expect(store.get(openTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(true)
  })

  it('never moves focus off another app when a close request targets the assistant', () => {
    const store = createStore()
    store.set(openAppTabAtom, app)
    const appTab = store.get(openTabsAtom).find(tab => tab.appId === app.id)!
    store.set(activeTabIdAtom, appTab.id)

    store.set(closeTabAtom, POLO_TAB_ID)

    expect(store.get(activeTabIdAtom)).toBe(appTab.id)
    expect(store.get(openTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(true)
  })

  it('keeps regular webapp close semantics intact', () => {
    const store = createStore()
    store.set(openAppTabAtom, app)
    const appTab = store.get(openTabsAtom).find(tab => tab.appId === app.id)!
    store.set(activeTabIdAtom, appTab.id)

    // Closing the active webapp tab keeps the existing replacement rule: the
    // tab at the closed slot's position (the assistant, pinned first here).
    store.set(closeTabAtom, appTab.id)
    expect(store.get(openTabsAtom).some(tab => tab.id === appTab.id)).toBe(false)
    expect(store.get(activeTabIdAtom)).toBe(POLO_TAB_ID)
    expect(store.get(openTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(true)
  })
})

// POO-205: the enterprise knowledge base built-in app/tab retired (Spec Q5/Q6
// — chat is a base capability, knowledge flows through the project shared-file
// area). The retired tab-type surface and its single-instance ordering tests
// went with it; legacy persisted kb tabs are dropped on restore instead.

// POO-205 C4 (R4/R5/R6), POO-269 D9: the committed-space gate. The Polo tab
// retires from the VISIBLE strip in ANY committed space — personal and
// enterprise alike (chat lives only inside project tabs) — while staying in
// openTabsAtom for persistence/mounting; only an uncommitted space (null)
// keeps the full list. Project-tab close returns Home; new project tabs
// append so ⌘-digit mapping is stable.
describe('tab browser committed space (POO-205 C4, POO-269 D9)', () => {
  const enterprise = (store: ReturnType<typeof createStore>) =>
    store.set(committedSpaceKindAtom, 'enterprise')

  it('visibleTabsAtom keeps the full list only in an uncommitted (null) space; personal retires Polo too', () => {
    const store = createStore()
    expect(store.get(visibleTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(true)

    store.set(committedSpaceKindAtom, 'personal')
    expect(store.get(visibleTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(false)
    // The Polo tab itself is still persisted/mounted — only its visibility went.
    expect(store.get(openTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(true)
  })

  it('visibleTabsAtom drops the retired Polo tab in an enterprise space too; openTabsAtom keeps it', () => {
    const store = createStore()
    enterprise(store)

    expect(store.get(visibleTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(false)
    // The Polo tab itself is still persisted/mounted — only its visibility went.
    expect(store.get(openTabsAtom).some(tab => tab.id === POLO_TAB_ID)).toBe(true)
  })

  it('closing the ACTIVE project tab returns Home (R5) — never a neighbor conversation', () => {
    const store = createStore()
    store.set(openProjectTabAtom, project)
    const projectTabId = store.get(openTabsAtom).find(tab => tab.type === 'project')!.id
    enterprise(store)
    store.set(openAppTabAtom, app)
    const appTab = store.get(openTabsAtom).find(tab => tab.appId === app.id)!

    store.set(activeTabIdAtom, projectTabId)
    // Move the project tab BEFORE the webapp so the old neighbor rule would
    // have replaced it with the webapp — R5 must still answer Home.
    store.set(openTabsAtom, [
      ...store.get(openTabsAtom).filter(tab => tab.id !== projectTabId).slice(0, 1),
      store.get(openTabsAtom).find(tab => tab.id === projectTabId)!,
      ...store.get(openTabsAtom).filter(tab => tab.id !== projectTabId).slice(1),
    ])

    store.set(closeTabAtom, projectTabId)
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    expect(store.get(openTabsAtom).some(tab => tab.id === projectTabId)).toBe(false)
    expect(store.get(openTabsAtom).some(tab => tab.id === appTab.id)).toBe(true)
  })

  it('closing a NON-active project tab leaves the active tab alone (R5)', () => {
    const store = createStore()
    store.set(openProjectTabAtom, project)
    const projectTabId = store.get(openTabsAtom).find(tab => tab.type === 'project')!.id
    store.set(openAppTabAtom, app)
    const appTab = store.get(openTabsAtom).find(tab => tab.appId === app.id)!

    store.set(closeTabAtom, projectTabId)
    expect(store.get(activeTabIdAtom)).toBe(appTab.id)
    expect(store.get(openTabsAtom).some(tab => tab.id === projectTabId)).toBe(false)
  })

  it('enterprise webapp close falls back PAST the Polo ghost to the next visible tab', () => {
    const store = createStore()
    store.set(openAppTabAtom, app)
    const appTab = store.get(openTabsAtom).find(tab => tab.appId === app.id)!
    store.set(openProjectTabAtom, { ...project, projectId: 'proj-2', name: 'Beta project' })
    const projectTabId = store.get(openTabsAtom).find(tab => tab.project?.projectId === 'proj-2')!.id
    enterprise(store)
    store.set(activeTabIdAtom, appTab.id)

    // Uncommitted (null)-space close semantics (fallback = Polo) are pinned
    // by the POO-104 describe above; here the visible fallback must skip Polo.
    store.set(closeTabAtom, appTab.id)
    expect(store.get(activeTabIdAtom)).toBe(projectTabId)
    expect(store.get(activeTabIdAtom)).not.toBe(POLO_TAB_ID)
  })

  it('enterprise close of the LAST visible tab lands Home — never the invisible Polo', () => {
    const store = createStore()
    store.set(openAppTabAtom, app)
    const appTab = store.get(openTabsAtom).find(tab => tab.appId === app.id)!
    enterprise(store)

    store.set(closeTabAtom, appTab.id)
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
  })

  it('openProjectTabAtom APPENDS a new tab at the end (R6) — ⌘-digit order stays stable', () => {
    const store = createStore()
    enterprise(store)
    store.set(openAppTabAtom, app)

    store.set(openProjectTabAtom, project)
    const visible = store.get(visibleTabsAtom)
    expect(visible[visible.length - 1]?.type).toBe('project')
    expect(visible[visible.length - 1]?.project?.projectId).toBe('proj-1')
    // Polo stays first in the persistence array — only visibility is derived.
    expect(store.get(openTabsAtom)[0]?.id).toBe(POLO_TAB_ID)
  })

  it('openProjectTabAtom is idempotent per project: re-open only refreshes + activates', () => {
    const store = createStore()
    store.set(openProjectTabAtom, project)
    const first = store.get(openTabsAtom).filter(tab => tab.type === 'project')
    expect(first).toHaveLength(1)

    store.set(activeTabIdAtom, HOME_TAB_ID)
    store.set(openProjectTabAtom, { ...project, name: 'Alpha project (renamed)' })

    const tabs = store.get(openTabsAtom).filter(tab => tab.type === 'project')
    expect(tabs).toHaveLength(1)
    expect(tabs[0]!.title).toBe('Alpha project (renamed)')
    expect(store.get(activeTabIdAtom)).toBe(tabs[0]!.id)
  })
})

// POO-205 C9 (R12): the settings-save refresh path. updateProjectTabSnapshot
// is openProjectTab's comparison WITHOUT activation or creation — a closed
// project tab is never reopened, the strip focus never moves, and a no-op
// save writes nothing (the persistence effect stays quiet).
describe('updateProjectTabSnapshotAtom (C9 R12 settings-save refresh)', () => {
  it('refreshes title and the carried project snapshot on an OPEN tab, answering true', () => {
    const store = createStore()
    store.set(openProjectTabAtom, project)
    store.set(activeTabIdAtom, HOME_TAB_ID)

    const changed = store.set(updateProjectTabSnapshotAtom, {
      ...project,
      name: 'Alpha project (renamed)',
      purpose: 'new purpose',
      instructions: 'new instructions',
    } as typeof project)

    expect(changed).toBe(true)
    const tab = store.get(openTabsAtom).find(tab => tab.project?.projectId === 'proj-1')
    expect(tab!.title).toBe('Alpha project (renamed)')
    expect(tab!.project?.purpose).toBe('new purpose')
    expect(tab!.project?.instructions).toBe('new instructions')
    // Refresh never moves the strip focus.
    expect(store.get(activeTabIdAtom)).toBe(HOME_TAB_ID)
  })

  it('answers false and writes NOTHING for a no-op save (identical snapshot)', () => {
    const store = createStore()
    store.set(openProjectTabAtom, project)
    const before = store.get(openTabsAtom)

    const changed = store.set(updateProjectTabSnapshotAtom, { ...project })
    expect(changed).toBe(false)
    expect(store.get(openTabsAtom)).toBe(before)
  })

  it('answers false for a CLOSED project tab — never reopened by a settings save', () => {
    const store = createStore()
    expect(store.set(updateProjectTabSnapshotAtom, { ...project, name: 'fresh' } as typeof project)).toBe(false)
    expect(store.get(openTabsAtom).some(tab => tab.project?.projectId === 'proj-1')).toBe(false)
  })

  it('activating the tab it refreshes does not change the answer either way', () => {
    const store = createStore()
    store.set(openProjectTabAtom, project)

    // Active + identical → still a no-op.
    expect(store.set(updateProjectTabSnapshotAtom, { ...project })).toBe(false)
    // Active + changed → refresh, focus untouched.
    expect(store.set(updateProjectTabSnapshotAtom, { ...project, name: 'renamed again' } as typeof project)).toBe(true)
    expect(store.get(activeTabIdAtom)).toBe(projectTabId('proj-1'))
  })
})

// POO-259: the embedded payment center opens as a scope-singleton Polo tab.
// The tab model carries ONLY the non-secret scope identity — the /pay URL
// and any handoff ticket must never enter the atom (they stay view-local
// state), so nothing sensitive can reach persistence or logs through here.
describe('openPaymentCenterTabAtom (POO-259 payment center singleton)', () => {
  const paymentScope = {
    accountId: 'account-a',
    productSpaceId: 'space-1',
    workspaceId: 'ws-1',
    title: '积分与用量',
  }

  it('appends a webapp singleton tab carrying the scope identity, without any url, and activates it', () => {
    const store = createStore()
    store.set(openAppTabAtom, app)

    store.set(openPaymentCenterTabAtom, paymentScope)

    const paymentTabs = store.get(openTabsAtom).filter(tab => tab.id === PAYMENT_CENTER_TAB_ID)
    expect(paymentTabs).toHaveLength(1)
    const tab = paymentTabs[0]!
    expect(tab.appId).toBe(PAYMENT_CENTER_TAB_ID)
    expect(tab.type).toBe('webapp')
    expect(tab.title).toBe('积分与用量')
    expect(tab.paymentCenter).toEqual({ accountId: 'account-a', productSpaceId: 'space-1' })
    // SECURITY: no navigable state on the tab model — ever.
    expect(tab.url).toBeUndefined()
    expect(store.get(activeTabIdAtom)).toBe(PAYMENT_CENTER_TAB_ID)
    // Appends at the END (POO-205 C4 R6 contract): the ⌘-digit mapping of
    // the already-open tabs is not renumbered.
    const strip = store.get(openTabsAtom)
    expect(strip[strip.length - 1]!.id).toBe(PAYMENT_CENTER_TAB_ID)
  })

  it('re-opening only focuses the existing singleton — no duplicate, carried snapshot untouched', () => {
    const store = createStore()
    store.set(openPaymentCenterTabAtom, paymentScope)
    store.set(activeTabIdAtom, HOME_TAB_ID)

    // A different title AND a different account+space scope: still just a
    // focus — the tab snapshot refresh is the view's business, and the
    // scope-keyed provider guarantees one payment tab per visible scope.
    store.set(openPaymentCenterTabAtom, { ...paymentScope, accountId: 'account-b', productSpaceId: 'space-2', title: 'Another title' })

    const paymentTabs = store.get(openTabsAtom).filter(tab => tab.id === PAYMENT_CENTER_TAB_ID)
    expect(paymentTabs).toHaveLength(1)
    expect(paymentTabs[0]!.title).toBe('积分与用量')
    expect(paymentTabs[0]!.paymentCenter).toEqual({ accountId: 'account-a', productSpaceId: 'space-1' })
    expect(paymentTabs[0]!.url).toBeUndefined()
    expect(store.get(activeTabIdAtom)).toBe(PAYMENT_CENTER_TAB_ID)
  })
})


// POO-326 U5: the embedded admin console opens as a per-kind scope singleton.
// The tab model carries ONLY the non-secret account identity and the kind —
// the handoff landing URL and its `#ticket` fragment must never enter the
// atom (they stay view-local state).
describe('openAdminConsoleTabAtom (POO-326 admin console singletons)', () => {
  const baseScope = { accountId: 'account-a', title: '企业管理后台' }

  it('appends one webapp singleton tab per kind with the constant id, without any url, and activates it', () => {
    const store = createStore()
    store.set(openAppTabAtom, app)

    store.set(openAdminConsoleTabAtom, { ...baseScope, kind: 'enterprise-console' })
    store.set(openAdminConsoleTabAtom, { accountId: 'account-a', title: '创作者中心', kind: 'creator-center' })
    store.set(openAdminConsoleTabAtom, { accountId: 'account-a', title: '新建企业空间', kind: 'create-enterprise' })

    const strip = store.get(openTabsAtom)
    expect(strip.filter(tab => tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID)).toHaveLength(1)
    expect(strip.filter(tab => tab.id === ADMIN_CONSOLE_CREATOR_TAB_ID)).toHaveLength(1)
    expect(strip.filter(tab => tab.id === ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID)).toHaveLength(1)
    expect(strip[strip.length - 1]!.id).toBe(ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID)
    expect(store.get(activeTabIdAtom)).toBe(ADMIN_CONSOLE_CREATE_ENTERPRISE_TAB_ID)

    const enterprise = strip.find(tab => tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID)!
    expect(enterprise.type).toBe('webapp')
    expect(enterprise.adminConsole).toEqual({ accountId: 'account-a', kind: 'enterprise-console' })
    expect(enterprise.url).toBeUndefined()
  })

  it('re-opening a kind only focuses its existing singleton — no duplicate', () => {
    const store = createStore()
    store.set(openAdminConsoleTabAtom, { ...baseScope, kind: 'enterprise-console' })
    store.set(activeTabIdAtom, HOME_TAB_ID)

    store.set(openAdminConsoleTabAtom, { accountId: 'account-other', title: '别的账号的后台', kind: 'enterprise-console' })

    const enterpriseTabs = store.get(openTabsAtom).filter(tab => tab.id === ADMIN_CONSOLE_ENTERPRISE_TAB_ID)
    expect(enterpriseTabs).toHaveLength(1)
    // The carried snapshot is untouched — refresh is the view's business.
    expect(enterpriseTabs[0]!.adminConsole).toEqual({ accountId: 'account-a', kind: 'enterprise-console' })
    expect(enterpriseTabs[0]!.title).toBe('企业管理后台')
    expect(store.get(activeTabIdAtom)).toBe(ADMIN_CONSOLE_ENTERPRISE_TAB_ID)
  })
})
