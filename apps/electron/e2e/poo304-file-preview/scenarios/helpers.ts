/**
 * Shared scenario helpers for the POO-304 harness. Not registry entries —
 * imported by scenario files only.
 */
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserAreaTabInfo } from '@polo-ai/shared/protocol'
import type { ScenarioContext } from './types'

/** The fixture session's file tabs from the MAIN-side truth (typed). */
export async function sessionTabs(ctx: ScenarioContext): Promise<BrowserAreaTabInfo[]> {
  const infos = await ctx.browserArea.list() as Array<{ tabs?: BrowserAreaTabInfo[] }>
  return infos.find(info => Array.isArray(info.tabs))?.tabs ?? []
}

export const delay = (ms = 150) => new Promise<void>(r => setTimeout(r, ms))

export async function until(probe: () => unknown | Promise<unknown>, ms = 20000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await probe()) return } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 160)}`)
}

/** Resolves when the page finished loading the given URL fragment. */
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
        else arm()
      })
    }
    arm()
  })
}

/** The host page's `window.__harness` facade (see pages/host.tsx). */
export interface Harness {
  ready: true
  state(): Promise<HostState>
  reset(): boolean
  clickEntry(): boolean
  entryPresent(): boolean
  openLink(url: string): Promise<void>
  openFileLink(path: string): Promise<'opened' | 'preview'>
  openFile(input: Record<string, unknown>): Promise<{ status?: string; tabId?: string }>
  officeDom(): Promise<OfficeDom | null>
  fileDom(): Promise<FileDom>
  tabStripDom(): Promise<TabStripDom>
  secDispatch(kind: 'click' | 'mouseover'): Promise<SecDispatchResult>
  watchOfficePreview(): boolean
  officePreviewSeen(): boolean
  clickLargeConfirm(confirm: boolean): boolean
  clickPcRefItem(assetId: string): boolean
  expandPcRefs(): boolean
  pcRefsRowPresent(): boolean
  osActionCount(): number
}

export interface HostState {
  hasArea: boolean
  collapsed: boolean | null
  popout: unknown
  compact: boolean
  shellWidth: number
  activeTabId: string | null
  tabs: Array<{ id: string; kind: string; role: string; url: string; title: string; file?: Record<string, unknown> | null; sizeBytes?: number | null }>
  entry: { toggle: boolean; popout: boolean; pressed: boolean }
  sandboxViewer: { present: boolean; toasts: string[]; outsideScopeToast: boolean; sensitiveToast: boolean }
  fileFallbacks: Array<Record<string, unknown>>
}

export interface OfficeDom {
  present: boolean
  kind: string | null
  pending: boolean
  content: { docx: number; xlsx: number; pptx: number; sheetTabs: number | null }
  header: { titles: string[]; text: string } | null
  textVersion: { notice: boolean; openExternal: boolean; bodyChars: number } | null
}

export interface FileDom {
  viewerPresent: boolean
  testids: string[]
  noPreviewText: string | null
  downloadingText: string | null
  tooLarge: boolean
  imageUnsupported: boolean
  sourceOnly: boolean
  largeConfirmPresent: boolean
  largeConfirmText: string | null
}

export interface TabStripDom {
  tabs: Array<{ id: string | null; title: string; active: boolean }>
  contentFilePresent: boolean
}

export interface SecDispatchResult {
  dispatched: number
  linksSeen: number
  javascriptLinks: number
  locationAfter: string
  alerts: number
  windowOpens: number
}

export function harness(host: BrowserWindow) {
  const hostJs = <T = unknown>(expr: string): Promise<T> => host.webContents.executeJavaScript(expr) as Promise<T>
  return {
    hostJs,
    h: () => hostJs<Harness>('window.__harness'),
    state: (): Promise<HostState> => hostJs('window.__harness.state()'),
    officeDom: (): Promise<OfficeDom | null> => hostJs('window.__harness.officeDom()'),
    fileDom: (): Promise<FileDom> => hostJs('window.__harness.fileDom()'),
    tabStrip: (): Promise<TabStripDom> => hostJs('window.__harness.tabStripDom()'),
  }
}

/** Wait for the office preview to be READY: `office-preview` present, the
 * lazy chunk's `office-preview-pending` spinner gone, AND the content root
 * actually holding nodes — docx-preview's renderAsync finishes AFTER the
 * Suspense fallback is gone, so the spinner check alone races the document. */
export async function awaitOfficeReady(hostWindow: BrowserWindow, ms = 40000): Promise<OfficeDom> {
  const { hostJs } = harness(hostWindow)
  await until(async () => {
    const dom = await hostJs<OfficeDom | null>('window.__harness.officeDom()')
    if (!dom?.present || dom.pending) return false
    const contentNodes = await hostJs<number>(
      `(() => { const c = document.querySelector('[data-testid="office-docx-content"], [data-testid="office-xlsx-content"], [data-testid="office-pptx-content"]'); return c ? c.childElementCount : 0 })()`,
    )
    return contentNodes > 0
  }, ms)
  const dom = await hostJs<OfficeDom | null>('window.__harness.officeDom()')
  if (!dom) throw new Error('officeDom() returned null after readiness')
  return dom
}

/** Open a file through the production bridge and wait for the area mirror. */
export async function openFileAndWait(ctx: ScenarioContext, path: string): Promise<{ tabId: string | undefined; state: HostState }> {
  const { hostJs, state } = harness(ctx.host)
  const before = await state()
  const result = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile(${JSON.stringify({ path })})`)
  if (result?.status !== 'opened') throw new Error(`openFile returned ${JSON.stringify(result)} for ${path}`)
  await until(async () => {
    const current = await state()
    return current.tabs.length >= before.tabs.length + 1
  })
  return { tabId: result.tabId, state: await state() }
}

/** Close every file tab of the fixture session through the renderer API. */
export async function closeAllTabs(ctx: ScenarioContext): Promise<void> {
  const { hostJs, state } = harness(ctx.host)
  for (let guard = 0; guard < 20; guard++) {
    const current = await state()
    if (current.tabs.length === 0) break
    const last = current.tabs[current.tabs.length - 1]!
    await hostJs(`window.electronAPI.browserArea.closeTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(last.id)} })`).catch(() => {})
    await until(async () => (await state()).tabs.length < current.tabs.length, 10000)
  }
  await until(async () => (await ctx.manager.listInstances()).length === 0, 10000)
}
