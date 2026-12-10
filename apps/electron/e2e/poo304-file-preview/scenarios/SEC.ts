/**
 * SEC-01/02/03 — 不可信文档的安全面（probe 夹具入库）：
 * - SEC-01：probe-docx 的 `javascript:` 超链接（Target="javascript:window.
 *   __XSS='docx-hyperlink';void(0)"）在渲染根上派发真实 click —— location
 *   不变，主进程 openUrl/openFile 记录里没有 javascript: 目标；
 * - SEC-02：probe-xlsx 渲染根上派发 mouseover + click —— 劫持的 window.alert
 *   计数为 0；
 * - SEC-03：probe-pptx 渲染根上派发 click —— 劫持的 window.open 计数为 0。
 *
 * 三个场景向真实渲染器喂敌意文档：宿主页（production surface）可能出现
 * 不可信内容噪音，用 claimConsoleErrors() 声明本场景的 console 错误（逐条
 * 记入 runtime.json，未声明的错误仍然失败整轮运行）。
 * 实现单元：U4/D8 FP-21（SEC-01..03，Plan Proof 表）。
 */
import type { Scenario } from './types'
import { awaitOfficeReady, harness, closeAllTabs } from './helpers'
import type { SecDispatchResult } from './helpers'

export const sec01: Scenario = {
  id: 'SEC-01',
  title: 'javascript: 超链接点击：location 不变、无 openUrl/openFile 外呼',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs } = harness(host)
    const before = host.webContents.getURL()
    const opened = await hostJs<{ status?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(`${ctx.workspace}/fixtures/probe-docx.docx`)} })`)
    ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)
    await awaitOfficeReady(host)

    const result = await hostJs<SecDispatchResult>('window.__harness.secDispatch("click")')
    ctx.check('探针命中 javascript: 超链接（断言非空转）', result.javascriptLinks >= 1, result)
    ctx.check('location.href 不变', result.locationAfter === before, { locationAfter: result.locationAfter, before })
    const jsOpens = ctx.osOpens().filter(r => r.target.toLowerCase().startsWith('javascript:'))
    ctx.check('openUrl/openFile 外呼记录无 javascript: 目标', jsOpens.length === 0, { osOpens: ctx.osOpens(), jsOpens })

    // Hostile-document noise on the production host page is expected here —
    // claimed per entry, visible in runtime.json.
    ctx.claimConsoleErrors()
    await ctx.capture('SEC-01-docx-javascript-link', 'host')
    await ctx.evidence('SEC-01', { result, osOpens: ctx.osOpens() })
    await closeAllTabs(ctx)
  },
}

export const sec02: Scenario = {
  id: 'SEC-02',
  title: 'xlsx 渲染根 mouseover/click：window.alert 0 次',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs } = harness(host)
    const opened = await hostJs<{ status?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(`${ctx.workspace}/fixtures/probe-xlsx.xlsx`)} })`)
    ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)
    await awaitOfficeReady(host, 60000)

    const over = await hostJs<SecDispatchResult>('window.__harness.secDispatch("mouseover")')
    const click = await hostJs<SecDispatchResult>('window.__harness.secDispatch("click")')
    ctx.check('探针有派发目标', over.dispatched >= 1 && click.dispatched >= 1, { over, click })
    ctx.check('window.alert 全程 0 次', over.alerts === 0 && click.alerts === 0, { alertsOver: over.alerts, alertsClick: click.alerts })

    ctx.claimConsoleErrors()
    await ctx.capture('SEC-02-xlsx-alert-probe', 'host')
    await ctx.evidence('SEC-02', { over, click })
    await closeAllTabs(ctx)
  },
}

export const sec03: Scenario = {
  id: 'SEC-03',
  title: 'pptx 渲染根 click：window.open 0 次',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs } = harness(host)
    const opened = await hostJs<{ status?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(`${ctx.workspace}/fixtures/probe-pptx.pptx`)} })`)
    ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)
    await awaitOfficeReady(host, 60000)

    const result = await hostJs<SecDispatchResult>('window.__harness.secDispatch("click")')
    ctx.check('探针有派发目标', result.dispatched >= 1, result)
    ctx.check('window.open 全程 0 次', result.windowOpens === 0, { windowOpens: result.windowOpens })
    ctx.check('location.href 不变', result.locationAfter === host.webContents.getURL(), { locationAfter: result.locationAfter })

    ctx.claimConsoleErrors()
    await ctx.capture('SEC-03-pptx-window-open-probe', 'host')
    await ctx.evidence('SEC-03', { result })
    await closeAllTabs(ctx)
  },
}
