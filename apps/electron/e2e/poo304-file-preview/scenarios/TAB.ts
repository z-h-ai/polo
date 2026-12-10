/**
 * TAB-01..04 — 页签体系行为：
 * - TAB-01：区域收起时 openFile → 自动展开并切换到新页签；
 * - TAB-02：同一路径再次打开 → 切回既有页签（不重复开）；
 * - TAB-03：范围外 HTML（home 内、session ∪ workspace 外）→ 只读源码页签
 *   （file.state='source-only' + browser-area-file-source-only 面）；
 * - TAB-04：窄屏（<768px）自动弹出独立窗口，Excel 与 PPT 在 carrier 里
 *   真实渲染；拉宽自动收回。
 *
 * 实现单元：U2/U3/U6（TAB-01..04，Plan Proof 表；窄屏驱动照 poo265 BROWSER-08）。
 */
import type { BrowserWindow } from 'electron'
import type { Scenario } from './types'
import { awaitOfficeReady, harness, until, closeAllTabs, delay } from './helpers'

async function openAndWait(ctx: Parameters<Scenario['run']>[0], path: string): Promise<string> {
  const { hostJs, state } = harness(ctx.host)
  const before = await state()
  const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(path)} })`)
  if (opened?.status !== 'opened') throw new Error(`openFile returned ${JSON.stringify(opened)} for ${path}`)
  await until(async () => (await state()).tabs.length >= before.tabs.length + 1, 20000)
  return opened.tabId!
}

export const tab01: Scenario = {
  id: 'TAB-01',
  title: '收起时打开文件：区域自动展开并切换到新页签',
  unit: 'U2',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs, state } = harness(host)
    const first = `${ctx.workspace}/fixtures/probe-pptx.pptx`
    const path = `${ctx.workspace}/fixtures/probe-docx.docx`

    // The area must EXIST before it can be collapsed (a collapsed area with
    // zero tabs is just "no area") — open a first tab, then fold it.
    await openAndWait(ctx, first)
    await hostJs(`window.electronAPI.browserArea.setCollapsed({ sessionId: ${JSON.stringify(ctx.session)}, collapsed: true })`)
    await until(async () => (await state()).collapsed === true, 15000)
    ctx.check('前置：区域已收起（页签保留）', (await state()).collapsed === true && (await state()).tabs.length === 1, await state())

    const tabId = await openAndWait(ctx, path)
    await until(async () => {
      const current = await state()
      return current.collapsed === false && current.activeTabId === tabId
    }, 20000)
    const after = await state()
    ctx.check('openFile 自动展开区域', after.collapsed === false, after)
    ctx.check('自动切换到新页签（activeTabId）', after.activeTabId === tabId, after)
    ctx.check('入口按钮可点（展开态）', (await hostJs<boolean>('window.__harness.entryPresent()')))

    await ctx.capture('TAB-01-auto-expand', 'host')
    await ctx.evidence('TAB-01', { after })
    await closeAllTabs(ctx)
  },
}

export const tab02: Scenario = {
  id: 'TAB-02',
  title: '同一路径再次打开：切回既有页签，不重复开',
  unit: 'U2',
  status: 'implemented',
  async run(ctx) {
    const { state } = harness(ctx.host)
    const docxPath = `${ctx.workspace}/fixtures/probe-docx.docx`
    const xlsxPath = `${ctx.workspace}/fixtures/多表-排期.xlsx`

    const docxTabId = await openAndWait(ctx, docxPath)
    const xlsxTabId = await openAndWait(ctx, xlsxPath)
    let current = await state()
    ctx.check('前置：两个页签（docx + xlsx）', current.tabs.length === 2 && current.activeTabId === xlsxTabId, current.tabs)

    await awaitOfficeReady(ctx.host, 60000)
    const reopened = await harness(ctx.host).hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(docxPath)} })`)
    ctx.check('再次 openFile 同路径 → opened', reopened?.status === 'opened', reopened)
    await until(async () => (await state()).activeTabId === docxTabId, 15000)
    current = await state()
    ctx.check('切回既有 docx 页签（同 id）', current.activeTabId === docxTabId && reopened.tabId === docxTabId, { activeTabId: current.activeTabId, reopenedTabId: reopened.tabId })
    ctx.check('没有第三个页签', current.tabs.length === 2, current.tabs)

    await ctx.capture('TAB-02-dedup-switch', 'host')
    await ctx.evidence('TAB-02', { docxTabId, xlsxTabId, tabs: current.tabs })
    await closeAllTabs(ctx)
  },
}

export const tab03: Scenario = {
  id: 'TAB-03',
  title: '范围外 HTML（home 内、scope 外）：只读源码页签，不渲染为页面',
  unit: 'U2',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs, state } = harness(host)
    const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(ctx.outsideHtml)} })`)
    ctx.check('browserArea.openFile 返回 opened（preview scope 内）', opened?.status === 'opened', opened)

    await until(async () => (await hostJs<boolean>('window.__harness.fileDom().sourceOnly')), 20000)
    const dom = await hostJs<{ sourceOnly: boolean; testids: string[] }>('window.__harness.fileDom()')
    ctx.check('browser-area-file-source-only 面渲染', dom.sourceOnly && dom.testids.includes('browser-area-file-source-only'), dom)
    const tabs = (await state()).tabs
    ctx.check('页签 file.state=source-only', tabs.length === 1 && tabs[0]!.file?.state === 'source-only', tabs)
    ctx.check('没有 polo-file:// 页面地址（不可渲染为页面）', !String(tabs[0]!.url).startsWith('polo-file://'), tabs)

    await ctx.capture('TAB-03-outside-html-source-only', 'host')
    await ctx.evidence('TAB-03', { dom, tabs })
    await closeAllTabs(ctx)
  },
}

/** Drive a narrow→carrier→office-content round for ONE document. */
async function carrierRenderCheck(
  ctx: Parameters<Scenario['run']>[0],
  carrierWindow: BrowserWindow,
  testid: string,
  label: string,
): Promise<void> {
  await until(async () => {
    try {
      if (carrierWindow.isDestroyed()) return false
      return Boolean(await carrierWindow.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="${testid}"]'))`))
    } catch { return false }
  }, 60000)
  const rendered = Boolean(await carrierWindow.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="${testid}"]'))`))
  ctx.check(`${label} 在独立窗口里真实渲染（${testid}）`, rendered, { testid, url: carrierWindow.webContents.getURL() })
}

export const tab04: Scenario = {
  id: 'TAB-04',
  title: '窄屏自动弹出独立窗口：Excel 与 PPT 在 carrier 中真实渲染；拉宽自动收回',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { state } = harness(host)
    const original = host.getContentSize()
    const NARROW_WIDTH = 640

    try {
      // Leg 1: the two-sheet xlsx renders in the carrier.
      const xlsxTabId = await openAndWait(ctx, `${ctx.workspace}/fixtures/多表-排期.xlsx`)
      await awaitOfficeReady(host, 60000)
      host.setContentSize(NARROW_WIDTH, original[1]!)
      await until(async () => (await state()).compact === true, 15000)
      await until(() => ctx.browserArea.getPopoutWindows().length === 1, 20000)
      const carrier = ctx.browserArea.getPopoutWindows()[0]!
      await until(() => carrier.isVisible(), 20000)
      ctx.check('窄屏：独立窗口自动出现', ctx.browserArea.getPopoutWindows().length === 1, await state())
      await carrierRenderCheck(ctx, carrier, 'office-xlsx-content', 'Excel')
      await carrierRenderCheck(ctx, carrier, 'office-xlsx-sheet-tabs', 'Excel 页签条')
      await ctx.capture('TAB-04-narrow-carrier-xlsx', carrier.webContents)
      await ctx.capture('TAB-04-narrow-host-xlsx', 'host')

      // Widen → the AUTO carrier returns to the pane.
      host.setContentSize(original[0]!, original[1]!)
      await until(async () => (await state()).compact === false, 15000)
      await until(async () => (await state()).popout === null, 20000)
      await until(() => ctx.browserArea.getPopoutWindows().length === 0, 15000)
      ctx.check('拉宽：自动收回（popout null）', (await state()).popout === null, await state())

      // Leg 2: the pptx renders in the carrier.
      await openAndWait(ctx, `${ctx.workspace}/fixtures/probe-pptx.pptx`)
      await awaitOfficeReady(host, 60000)
      host.setContentSize(NARROW_WIDTH, original[1]!)
      await until(async () => (await state()).compact === true, 15000)
      await until(() => ctx.browserArea.getPopoutWindows().length === 1, 20000)
      const carrier2 = ctx.browserArea.getPopoutWindows()[0]!
      await until(() => carrier2.isVisible(), 20000)
      await carrierRenderCheck(ctx, carrier2, 'office-pptx-content', 'PPT')
      await ctx.capture('TAB-04-narrow-carrier-pptx', carrier2.webContents)
    } finally {
      try { host.setContentSize(original[0]!, original[1]!) } catch { /* host may be dying */ }
      await delay()
      await closeAllTabs(ctx)
    }
  },
}
