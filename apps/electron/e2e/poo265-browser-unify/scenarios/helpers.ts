/**
 * Shared scenario helpers (U4b). Not a registry entry — imported by the
 * scenario files only.
 */
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserPaneManager } from '../../../src/main/browser-pane-manager'

export const delay = (ms = 150) => new Promise<void>(r => setTimeout(r, ms))

export async function until(probe: () => unknown | Promise<unknown>, ms = 15000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await probe()) return } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 120)}`)
}

export async function untilValue<T>(probe: () => T | null | undefined | Promise<T | null | undefined>, ms = 15000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const value = await probe()
      if (value) return value
    } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 120)}`)
}

/** Resolves on the page's own did-finish-load for the target URL; the poll
 * fallback covers the case where the load finished before we subscribed.
 * r1 m5: the match is a SUBSTRING test so a file:// page can be awaited by
 * its document name (the new-tab example card) — for the http fixture URLs
 * the existing call sites pass it is equivalent to the old prefix test. */
export function waitLoaded(wc: WebContents, urlPart: string, ms = 20000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearInterval(poll)
      clearTimeout(timer)
      resolve()
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      clearInterval(poll)
      clearTimeout(timer)
      reject(new Error(message))
    }
    const timer = setTimeout(() => fail(`did-finish-load timeout for ${urlPart}`), ms)
    const poll = setInterval(() => {
      if (wc.isDestroyed()) { fail('page webContents destroyed while loading'); return }
      if (!wc.isLoading() && wc.getURL().includes(urlPart)) done()
    }, 60)
    const arm = () => {
      wc.once('did-finish-load', () => {
        if (wc.getURL().includes(urlPart)) done()
        else arm() // an intermediate document (e.g. empty state) finished first
      })
    }
    arm()
  })
}

/** The renderer-side mirror state the host page exposes. */
export type HostState = {
  hasArea: boolean
  collapsed: boolean | null
  popout: unknown
  /** U6 / BROWSER-08: the narrow-layout signal (shell container <768px). */
  compact: boolean
  shellWidth: number
  activeTabId: string | null
  tabs: Array<{ id: string; kind: string; role: string; url: string; title: string }>
  entry: { toggle: boolean; popout: boolean; pressed: boolean }
  toolbarButtons: number
  /** r1 m6: the LIVE instance mirror count (useBrowserPaneEvents). */
  mirrorInstances: number
  /** The nav row's language-neutral control state; null while no pane renders.
   * backDisabled / forwardDisabled read the row's FIRST TWO buttons (the
   * BrowserControls back / forward pair — see the host page's navRow reader). */
  navRow: { buttons: number; disabled: number; backDisabled: boolean | null; forwardDisabled: boolean | null } | null
}

export function hostStateReader(host: BrowserWindow) {
  const hostJs = <T = unknown>(expr: string): Promise<T> => host.webContents.executeJavaScript(expr) as Promise<T>
  return {
    hostJs,
    state: (): Promise<HostState> => hostJs('window.__harness.state()'),
  }
}

/** Find the LAST created instance (tabs are created in order). */
export function lastInstanceId(manager: BrowserPaneManager): string {
  const instances = manager.listInstances()
  return instances[instances.length - 1]!.id
}

/** Close every tab of the fixture session through the renderer API. */
export async function closeAllTabs(host: BrowserWindow, sessionId: string, manager: BrowserPaneManager): Promise<void> {
  const hostJs = hostStateReader(host).hostJs
  // Close non-assistant tabs first: the assistant tab would pop a confirm
  // dialog (stubbed default = cancel, so it would never close).
  for (let guard = 0; guard < 20; guard++) {
    const tabs = manager.listInstances().filter(i => i.ownerSessionId === sessionId && (i as unknown as { role?: string }).role !== 'agent')
    if (tabs.length === 0) break
    await hostJs(`window.electronAPI.browserArea.closeTab({ sessionId: ${JSON.stringify(sessionId)}, tabId: ${JSON.stringify(tabs[tabs.length - 1]!.id)} })`).catch(() => {})
    await until(() => manager.getInstance(tabs[tabs.length - 1]!.id) === undefined, 10000)
  }
}
