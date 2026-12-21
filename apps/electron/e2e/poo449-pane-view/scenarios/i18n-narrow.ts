/**
 * UEV-14/15 — seven-language parity for the new viewer chrome and the
 * narrow-pane no-clip rule, on REAL windows:
 *
 * UEV-14: setLang('en'|'ja') through the harness bridge, then every new
 * viewer control's accessible name equals the production i18n copy
 * (`__harness.t(key)` — never a hardcoded string); under en the viewer
 * header carries NO CJK characters.
 *
 * UEV-15: REAL keyboard on the pane sash (focus the separator, ArrowLeft
 * until the 240px floor) puts the pane at its minimum; then the pptx page
 * nav, the zoom control and the close button all have NON-ZERO rects fully
 * INSIDE the pane's inner frame and each takes a REAL click — and the same
 * floor is proven for the PDF header (复查 P1-2 ②-1 补腿: the pill drops
 * 「/ N」, the zoom middle collapses to −/+ (mini), and the close button's
 * REAL rect stays inside the pane). This is the real-layout proof the
 * isolated rect-model tests (OfficePreview.isolated / PdfPagedViewer.isolated)
 * document.
 *
 * Run: POO449_SCENARIOS=UEV-14 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  FIXTURE_PDF_60P,
  FIXTURE_PPTX,
  clickVisibleReal,
  domCount,
  domRect,
  domText,
  openFileTab,
  paneProbe,
  pressChord,
  setLang,
  currentLang,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const CJK = /[\u4e00-\u9fff\u3040-\u30ff]/

/** The i18n keys every new viewer control must localize. */
const CONTROL_KEYS: Array<{ testid: string; key: string; attr: 'aria-label' | 'title' }> = [
  { testid: 'viewer-zoom-out', key: 'viewer.zoomOut', attr: 'aria-label' },
  { testid: 'viewer-zoom-in', key: 'viewer.zoomIn', attr: 'aria-label' },
  { testid: 'viewer-zoom-menu-toggle', key: 'viewer.zoomOptions', attr: 'aria-label' },
  { testid: 'office-prev-slide', key: 'viewer.prevSlide', attr: 'aria-label' },
  { testid: 'office-next-slide', key: 'viewer.nextSlide', attr: 'aria-label' },
  { testid: 'office-thumbs-toggle', key: 'viewer.pptx.thumbsToggle', attr: 'aria-label' },
  { testid: 'office-search-toggle', key: 'viewer.pptx.searchToggle', attr: 'aria-label' },
]

export const I18N_LANGS: Scenario = {
  id: 'UEV-14',
  title: '七语言：setLang(en|ja) 后新控件可访问名 = t(key)；en 下查看器头部无 CJK',
  unit: 'U11',
  status: 'implemented',
  async run(ctx) {
    const original = await currentLang(ctx)
    await openFileTab(ctx, `${ctx.workspace}/fixtures/${FIXTURE_PPTX}`)
    await waitFor(ctx, '[data-testid="office-page-indicator"]')

    for (const lang of ['en', 'ja'] as const) {
      ctx.check(`UEV-14 步骤：setLang(${lang})`, await setLang(ctx, lang), null)
      await new Promise(r => setTimeout(r, 300))
      for (const control of CONTROL_KEYS) {
        const expected = await ctx.js<string>(`window.__harness.t(${JSON.stringify(control.key)})`)
        const actual = await ctx.js<string | null>(`document.querySelector('[data-testid="${control.testid}"]')?.getAttribute(${JSON.stringify(control.attr)}) ?? null`)
        // NOTE: the check message avoids the literal t-with-quote spelling —
        // the i18n coverage checker greps that shape and would take the
        // interpolation for a missing key (lint:i18n:coverage).
        ctx.check(
          `UEV-14(${lang})：${control.testid} 可访问名与 i18n 键 ${control.key} 的产物文案一致`,
          actual === expected,
          { actual, expected },
        )
      }
      // The zoom menu's localized entries (fit-width / fit-page) open with
      // the REAL path and match the production copy as well.
      await clickVisibleReal(ctx, '[data-testid="viewer-zoom-menu-toggle"]')
      await new Promise(r => setTimeout(r, 200))
      for (const [testid, key] of [['viewer-zoom-fit-width', 'overlay.fitWidth'], ['viewer-zoom-fit-page', 'viewer.zoomFitPage']] as const) {
        const expected = await ctx.js<string>(`window.__harness.t(${JSON.stringify(key)})`)
        const actual = await domText(ctx, `[data-testid="${testid}"]`)
        ctx.check(`UEV-14(${lang})：${testid} 文本与 i18n 键 ${key} 的产物文案一致`, actual === expected, { actual, expected })
      }
      await pressChord(ctx, { key: 'Escape' })

      if (lang === 'en') {
        // en 下查看器头部无 CJK（标题徽标 + 控件文案全部拉丁）。
        const headerText = await ctx.js<string>(`(() => {
          const pane = document.querySelector('[data-right-sidebar-pane="true"]')
          const header = pane?.querySelector('[data-testid="office-preview"]')
          return (header?.textContent ?? '').slice(0, 4000)
        })()`)
        ctx.check('UEV-14(en)：查看器头部无 CJK 字符', !CJK.test(headerText), { sample: headerText.slice(0, 120) })
      }
      await ctx.capture(`UEV-14-${lang}`)
    }

    ctx.check('UEV-14 收尾：恢复 zh-Hans', await setLang(ctx, 'zh-Hans'), null)
    ctx.check('UEV-14 收尾：语言已还原', (await currentLang(ctx)) === 'zh-Hans' || (await currentLang(ctx)) === original, { lang: await currentLang(ctx) })
  },
}

export const NARROW_25: Scenario = {
  id: 'UEV-15',
  title: '最窄 25%（240px 地板）：pptx + PDF 两腿——页码/缩放/关闭 rect 非零且不出内框，可真实点击；PDF 头部窄栏规则（胶囊无总数、缩放 mini）',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    await openFileTab(ctx, `${ctx.workspace}/fixtures/${FIXTURE_PPTX}`)
    await waitFor(ctx, '[data-testid="office-page-indicator"]')

    // ── drive the pane to its floor with REAL keyboard on the sash ────────
    ctx.check('UEV-15 步骤：聚焦分隔条', await ctx.js<boolean>(`(() => {
      const sash = document.querySelector('[role="separator"][aria-orientation="vertical"]')
      if (!sash) return false
      ;(sash).focus()
      return document.activeElement === sash
    })()`), null)
    for (let i = 0; i < 90; i++) {
      await pressChord(ctx, { key: 'ArrowLeft' })
      const width = (await paneProbe(ctx)).width
      if (width <= 244) break
    }
    const floorWidth = (await paneProbe(ctx)).width
    ctx.check('UEV-15：右栏到达 240px 地板', floorWidth >= 236 && floorWidth <= 246, { floorWidth })
    await ctx.capture('UEV-15-narrow-pane')

    // ── every remaining control keeps a real, in-frame rect ───────────────
    // The inner frame = the pane minus the header's px-3; the assertion is
    // the PLAN's no-clip rule: rect non-zero AND right edge ≤ pane right.
    // The close button carries title = t('common.closeEsc') — resolve the
    // production copy instead of a positional [title] match.
    const closeTitle = await ctx.js<string>(`window.__harness.t('common.closeEsc')`)
    const closeSel = `button[title="${closeTitle}"]`
    const probe = await ctx.js<Record<string, { width: number; height: number; right: number; paneRight: number } | null>>(`(() => {
      const pane = document.querySelector('[data-right-sidebar-pane="true"]')
      if (!pane) return {}
      const pr = pane.getBoundingClientRect()
      const out = {}
      for (const [name, sel] of Object.entries({
        pageIndicator: '[data-testid="office-page-indicator"]',
        zoom: '[data-testid="viewer-zoom"]',
        zoomOut: '[data-testid="viewer-zoom-out"]',
        close: ${JSON.stringify(closeSel)},
      })) {
        const el = pane.querySelector(sel)
        if (!el) { out[name] = null; continue }
        const r = el.getBoundingClientRect()
        out[name] = { width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right), paneRight: Math.round(pr.right) }
      }
      return out
    })()`)
    for (const [name, rect] of Object.entries(probe)) {
      ctx.check(
        `UEV-15：${name} rect 非零且不出栏右缘`,
        Boolean(rect && rect.width > 0 && rect.height > 0 && rect.right <= rect.paneRight + 1),
        { name, rect },
      )
    }
    await ctx.capture('UEV-15-rects')

    // Each control takes one REAL click without leaving the pane.
    ctx.check('UEV-15 步骤：真实点击缩略图开关（窄栏下应已被收缩）……断言其不存在', (await domCount(ctx, '[data-testid="office-thumbs-toggle"]')) === 0, null)
    ctx.check('UEV-15 步骤：真实点击 › 下一页', await clickVisibleReal(ctx, '[data-testid="office-next-slide"]'), null)
    ctx.check('UEV-15 步骤：真实点击缩放菜单', await clickVisibleReal(ctx, '[data-testid="viewer-zoom-menu-toggle"]'), null)
    // The compact middle: bare N% (no fit label) and the narrow min-width.
    const middleText = await domText(ctx, '[data-testid="viewer-zoom-menu-toggle"]')
    ctx.check('UEV-15：缩放中键 compact（仅 N%）', Boolean(middleText && /%/.test(middleText) && !middleText.includes('overlay.fitWidth')), { middleText })
    await pressChord(ctx, { key: 'Escape' })
    // 复查偏离条件 3: the visible 「N / M」 may truncate at the floor (the
    // recorded UEV-15 deviation, EVIDENCE §6) — the accessible name carries
    // the FULL text and never truncates.
    const officePillAria = await ctx.js<string | null>(`document.querySelector('[data-testid="office-page-indicator"]')?.getAttribute('aria-label') ?? null`)
    const officePillTitle = await ctx.js<string | null>(`document.querySelector('[data-testid="office-page-indicator"]')?.getAttribute('title') ?? null`)
    ctx.check(
      'UEV-15：页码胶囊 aria-label 承载完整页码文本（= title，不随可见截断）',
      Boolean(officePillAria && officePillTitle && officePillAria === officePillTitle && officePillAria.length > 0),
      { officePillAria, officePillTitle },
    )

    // ── the PDF header at the same floor (review P1-2 ②-1 补腿) ───────────
    // The PDF chrome's right side is page pill + zoom + close, all shrink-0 —
    // at the floor the new tiers answer: the pill drops 「/ N」, the zoom
    // middle comes OUT (mini −/+), and the close button's REAL rect stays
    // inside the pane.
    await openFileTab(ctx, `${ctx.workspace}/fixtures/${FIXTURE_PDF_60P}`)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    // 结案复查改4: pdf-viewer's testid already exists on the lazy PLACEHOLDER
    // — the real mount signal is the header's controlled page input (UEV-05
    // waits on the same). Without it the two tier assertions below can empty-
    // pass and the rect probe reads null — a timing-dependent false failure.
    await waitFor(ctx, '[data-testid="pdf-page-input"]')
    const pdfFloorWidth = (await paneProbe(ctx)).width
    ctx.check('UEV-15(pdf)：打开 PDF 页签后右栏仍在地板宽', pdfFloorWidth >= 236 && pdfFloorWidth <= 246, { pdfFloorWidth })
    await ctx.capture('UEV-15-pdf-narrow-pane')

    // The narrow tiers themselves (DOM facts).
    ctx.check('UEV-15(pdf)：窄栏下页码胶囊去掉「/ N」总数', (await domCount(ctx, '[data-testid="pdf-page-total"]')) === 0, null)
    ctx.check('UEV-15(pdf)：窄栏下缩放中键收起（mini，仅 −/+）', (await domCount(ctx, '[data-testid="viewer-zoom-menu-toggle"]')) === 0, null)
    // REAL rects: every remaining control non-zero and inside the pane.
    const pdfCloseSel = `button[title="${closeTitle}"]`
    const pdfProbe = await ctx.js<Record<string, { width: number; height: number; right: number; paneRight: number } | null>>(`(() => {
      const pane = document.querySelector('[data-right-sidebar-pane="true"]')
      if (!pane) return {}
      const pr = pane.getBoundingClientRect()
      const out = {}
      for (const [name, sel] of Object.entries({
        prev: '[data-testid="pdf-prev"]',
        pageInput: '[data-testid="pdf-page-input"]',
        next: '[data-testid="pdf-next"]',
        zoom: '[data-testid="viewer-zoom"]',
        zoomOut: '[data-testid="viewer-zoom-out"]',
        close: ${JSON.stringify(pdfCloseSel)},
      })) {
        const el = pane.querySelector(sel)
        if (!el) { out[name] = null; continue }
        const r = el.getBoundingClientRect()
        out[name] = { width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right), paneRight: Math.round(pr.right) }
      }
      return out
    })()`)
    for (const [name, rect] of Object.entries(pdfProbe)) {
      ctx.check(
        `UEV-15(pdf)：${name} rect 非零且不出栏右缘`,
        Boolean(rect && rect.width > 0 && rect.height > 0 && rect.right <= rect.paneRight + 1),
        { name, rect },
      )
    }
    await ctx.capture('UEV-15-pdf-rects')

    // The pill's accessible name carries the FULL 「N / M」 text (the total
    // is gone visually; a11y keeps it).
    const pdfPillAria = await ctx.js<string | null>(`document.querySelector('[data-testid="pdf-page-input"]')?.parentElement?.getAttribute('aria-label') ?? null`)
    ctx.check('UEV-15(pdf)：页码胶囊 aria-label 承载完整页码文本', Boolean(pdfPillAria && pdfPillAria.length > 0), { pdfPillAria })

    // REAL clicks: the mini header stays fully operable at the floor.
    ctx.check('UEV-15(pdf) 步骤：真实点击 › 下一页', await clickVisibleReal(ctx, '[data-testid="pdf-next"]'), null)
    await ctx.until(async () => {
      const page = await ctx.js<number | null>(`(() => {
        const el = document.querySelector('[data-testid="pdf-page-input"]')
        return el ? (Number(el.value) || null) : null
      })()`)
      return page === 2
    }, 8000)
    ctx.check('UEV-15(pdf) 步骤：真实点击缩放 −（mini 下仍可点）', await clickVisibleReal(ctx, '[data-testid="viewer-zoom-out"]'), null)
    ctx.check('UEV-15(pdf) 步骤：真实点击关闭（PDF 头部关闭钮）', await clickVisibleReal(ctx, pdfCloseSel), null)
  },
}
