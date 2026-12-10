/**
 * TEXT-01 — 超过 react-xlsx 25 MiB 拒绝阈值（26,214,400 字节）的真实
 * .xlsx：不经任何渲染尝试，直接落到文字版本（office-text-version-notice +
 * office-text-version-open-external），且 office-preview 全程未出现。
 *
 * 大文件在运行时由 harness 用 jszip 以 STORE 压缩生成（合法最小 xlsx，
 * 单表 700 行 × ~14k 字符 inlineStr ≈ 37 MB，夹具不入库大文件）。文字版本
 * 是 FileViewerWithStatusSlot 位上的独立组件（office-preview 不存在），
 * 所以断言直接盯 office-text-version-* 的 DOM。
 * 实现单元：U4/D8 规则 11（TEXT-01，Plan Proof 表）。
 */
import type { Scenario } from './types'
import { harness, until, closeAllTabs, delay } from './helpers'

export const text01: Scenario = {
  id: 'TEXT-01',
  title: '超 25MiB xlsx → 文字版本（notice + 用默认应用打开），office-preview 全程未出现',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs } = harness(host)
    const path = `${ctx.workspace}/fixtures/大表格-超限.xlsx`
    // The watch must arm on a CLEAN slate: a previous scenario's office
    // preview may still be mounted while its teardown broadcast is in flight.
    await until(async () => !(await hostJs<boolean>(`Boolean(document.querySelector('[data-testid="office-preview"]'))`)), 15000)
    await hostJs('window.__harness.watchOfficePreview()')

    const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(path)} })`)
    ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)
    await until(async () => (await harness(host).state()).tabs.length >= 1, 20000)
    const mirrorTab = (await harness(host).state()).tabs.find(t => t.url === path)
    ctx.check('mirror 页签携带 >25MiB 的 sizeBytes（渲染门的事实来源）', typeof mirrorTab?.sizeBytes === 'number' && mirrorTab.sizeBytes > 26_214_400, { sizeBytes: mirrorTab?.sizeBytes, url: mirrorTab?.url })

    // Poll for the text version (an INDEPENDENT component — office-preview
    // must never exist in this flow), while the MutationObserver-backed flag
    // turns "office-preview never appeared" into a whole-run fact.
    let textReady = false
    const deadline = Date.now() + 60000
    while (Date.now() < deadline && !textReady) {
      const notice = await hostJs<boolean>(`Boolean(document.querySelector('[data-testid="office-text-version-notice"]'))`)
      const openExternal = await hostJs<boolean>(`Boolean(document.querySelector('[data-testid="office-text-version-open-external"]'))`)
      textReady = notice && openExternal
      if (!textReady) await delay(120)
    }
    ctx.check('office-preview 全程未出现（MutationObserver 采样）', !(await hostJs<boolean>('window.__harness.officePreviewSeen()')))
    ctx.check('office-text-version-notice + office-text-version-open-external 出现', textReady, { textReady })
    if (!textReady) throw new Error('TEXT-01: the text version never became ready')

    const bodyChars = await hostJs<number>(`(document.querySelector('[data-testid="office-text-version-body"]')?.textContent ?? '').length`)
    ctx.check('文字版本正文非空', bodyChars > 0, { bodyChars })

    // The 「用默认应用打开」 handoff — the platform action forwards to the
    // stub recorder; the scenario claims the OS records it asserts.
    const clicked = await hostJs<boolean>(`(() => { const b = document.querySelector('[data-testid="office-text-version-open-external"]'); b?.click(); return Boolean(b) })()`)
    await until(async () => ctx.osOpens().some(r => r.kind === 'openFile' && r.target === path), 10000)
    ctx.check('点击 open-external → 平台动作 openFile（外部打开）', clicked, { osOpens: ctx.osOpens() })
    ctx.claimOsOpens()

    await ctx.capture('TEXT-01-big-xlsx-text-version', 'host')
    await ctx.evidence('TEXT-01', { sizeBytes: mirrorTab?.sizeBytes, bodyChars, osOpens: ctx.osOpens() })
    await closeAllTabs(ctx)
  },
}
