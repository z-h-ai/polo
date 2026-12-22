/**
 * OFFICE-01 — docx 在内置渲染器中打开：office-preview 就绪、正文根
 * office-docx-content、头部按钮只含缩放/适合宽度/关闭且不出现文件名/路径。
 *
 * 驱动：browserArea.openFile（生产 Main 侧决策）→ 右栏 FileTabContent 的
 * office 分发 → OfficeDocumentView → 懒加载 OfficeDocxContent。
 * 实现单元：U4/D8（OFFICE-01，Plan Proof 表）。
 */
import type { Scenario } from './types'
import i18n from 'i18next'
import { awaitOfficeReady, harness, closeAllTabs, type OfficeDom } from './helpers'

/** The localized titles the office header MAY carry. POO-449 (U6b): the
 * merged ZoomControl answers zoom (viewer.zoomOut / zoomIn / zoomOptions —
 * 适合宽度 lives INSIDE its menu as a label-less item, no title attr), and
 * the pptx header adds the page chrome (‹/› + 缩略图 + 搜索 toggles).
 * Anything else (a file name, a path) is a failure. */
function expectedHeaderTitles(): string[] {
  return [
    'viewer.zoomOut', 'viewer.zoomIn', 'viewer.zoomOptions',
    'viewer.prevSlide', 'viewer.nextSlide',
    'viewer.pptx.thumbsToggle', 'viewer.pptx.searchToggle',
    'common.closeEsc',
  ].map(key => String(i18n.t(key)))
}

export async function assertOfficeHeader(ctx: Parameters<Scenario['run']>[0], dom: OfficeDom, label: string): Promise<void> {
  const expected = expectedHeaderTitles()
  const unexpected = dom.header!.titles.filter(title => !expected.includes(title))
  ctx.check(`${label}: 头部 button[title] 全集只含缩放/翻页/缩略图/搜索/关闭`, unexpected.length === 0, { titles: dom.header!.titles, unexpected })
  ctx.check(`${label}: 头部文本不含文件名/路径`, !/\.(docx|xlsx|pptx|doc|xls|ppt)\b/i.test(dom.header!.text) && !dom.header!.text.includes('/'), { headerText: dom.header!.text.slice(0, 120) })
}

export const office01: Scenario = {
  id: 'OFFICE-01',
  title: 'docx 真实渲染：office-preview 就绪 + office-docx-content + 头部按钮/文案边界',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs, state } = harness(host)
    const path = `${ctx.workspace}/fixtures/probe-docx.docx`
    const exists = hostJs<unknown>(`window.electronAPI.readFile(${JSON.stringify(path)}).then(() => true).catch(() => false)`)
    ctx.check('前置：probe-docx.docx 在夹具工作区内', Boolean(await exists), { path })

    const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(path)} })`)
    ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)

    const dom = await awaitOfficeReady(host)
    ctx.check('office-preview 就绪（pending 已消失）', dom.present && !dom.pending, dom)
    ctx.check('正文根 office-docx-content 渲染', dom.content.docx === 1, dom.content)
    await assertOfficeHeader(ctx, dom, 'docx')

    await ctx.capture('OFFICE-01-docx-rendered', 'host')
    await ctx.evidence('OFFICE-01', { dom, tabs: (await state()).tabs })
    await closeAllTabs(ctx)
  },
}

export const office02: Scenario = {
  id: 'OFFICE-02',
  title: 'xlsx 真实渲染（两表）：office-xlsx-content + office-xlsx-sheet-tabs 页签条',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs, state } = harness(host)
    const path = `${ctx.workspace}/fixtures/多表-排期.xlsx`
    const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(path)} })`)
    ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)

    const dom = await awaitOfficeReady(host, 60000)
    ctx.check('office-preview 就绪（pending 已消失）', dom.present && !dom.pending, dom)
    ctx.check('正文根 office-xlsx-content 渲染', dom.content.xlsx === 1, dom.content)
    ctx.check('两表工作簿渲染 office-xlsx-sheet-tabs（2 个页签）', dom.content.sheetTabs === 2, dom.content)
    await assertOfficeHeader(ctx, dom, 'xlsx')

    await ctx.capture('OFFICE-02-xlsx-rendered', 'host')
    await ctx.evidence('OFFICE-02', { dom, tabs: (await state()).tabs })
    await closeAllTabs(ctx)
  },
}

export const office03: Scenario = {
  id: 'OFFICE-03',
  title: 'pptx 真实渲染：office-pptx-content + 头部按钮/文案边界',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs, state } = harness(host)
    const path = `${ctx.workspace}/fixtures/probe-pptx.pptx`
    const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(path)} })`)
    ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)

    const dom = await awaitOfficeReady(host, 60000)
    ctx.check('office-preview 就绪（pending 已消失）', dom.present && !dom.pending, dom)
    ctx.check('正文根 office-pptx-content 渲染', dom.content.pptx === 1, dom.content)
    await assertOfficeHeader(ctx, dom, 'pptx')

    await ctx.capture('OFFICE-03-pptx-rendered', 'host')
    await ctx.evidence('OFFICE-03', { dom, tabs: (await state()).tabs })
    await closeAllTabs(ctx)
  },
}
