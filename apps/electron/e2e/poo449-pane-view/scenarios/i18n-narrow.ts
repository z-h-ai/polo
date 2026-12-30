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
  toasts,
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
    // 首跑修正: the right-pane width ratio persists in the harness profile's
    // localStorage across runs — a previous UEV-15 left it at the floor, and
    // below the header's narrow threshold the thumbs/search toggles COLLAPSE
    // (OfficePreview ②-3 tiers), so their accessible names read null. Widen
    // the pane back with REAL sash keys (each press waited out so the
    // handler reads a fresh closure) before the copy checks.
    {
      ctx.check('UEV-14 步骤：聚焦分隔条', await ctx.js<boolean>(`(() => {
        const sash = document.querySelector('[role="separator"][aria-orientation="vertical"]')
        if (!sash) return false
        ;(sash).focus()
        return document.activeElement === sash
      })()`), null)
      let prevWidth = (await paneProbe(ctx)).width
      for (let i = 0; i < 40 && prevWidth < 600; i++) {
        await pressChord(ctx, { key: 'ArrowRight' })
        const target = prevWidth
        await ctx.until(async () => (await paneProbe(ctx)).width > target, 3000).catch(() => {})
        const now = (await paneProbe(ctx)).width
        if (now > prevWidth) prevWidth = now
      }
      ctx.evidence('UEV-14-wide-pane', { width: prevWidth })
    }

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
        // en 下查看器头部「控件文案」无 CJK。首跑修正: the old probe read the
        // WHOLE office-preview subtree — it swept in the SLIDE CONTENT (the
        // fixture deck's Chinese copy by design) and the file-path badge
        // (the fixture's Chinese file name), neither of which is chrome.
        // The contract is the t-keyed chrome copy: every new control's
        // accessible name / visible label must be fully latin under en.
        const chromeSamples = await ctx.js<Array<{ sel: string; text: string }>>(`(() => {
          const sels = [
            '[data-testid="office-page-indicator"]',
            '[data-testid="viewer-zoom-menu-toggle"]',
            '[data-testid="viewer-zoom-out"]',
            '[data-testid="viewer-zoom-in"]',
            '[data-testid="office-prev-slide"]',
            '[data-testid="office-next-slide"]',
            '[data-testid="office-thumbs-toggle"]',
            '[data-testid="office-search-toggle"]',
          ]
          const out = []
          for (const sel of sels) {
            const el = document.querySelector(sel)
            if (!el) continue
            const text = ((el.getAttribute('aria-label') ?? '') + ' ' + (el.getAttribute('title') ?? '') + ' ' + (el.textContent ?? '')).trim()
            out.push({ sel, text })
          }
          return out
        })()`)
        const cjkHits = chromeSamples.filter(s => CJK.test(s.text))
        ctx.check('UEV-14(en)：查看器控件文案无 CJK 字符（路径徽标与幻灯片内容属内容非 chrome）', cjkHits.length === 0, { cjkHits: cjkHits.map(h => ({ sel: h.sel, sample: h.text.slice(0, 80) })), checked: chromeSamples.length })
      }
      await ctx.capture(`UEV-14-${lang}`)
    }

    ctx.check('UEV-14 收尾：恢复 zh-Hans', await setLang(ctx, 'zh-Hans'), null)
    ctx.check('UEV-14 收尾：语言已还原', (await currentLang(ctx)) === 'zh-Hans' || (await currentLang(ctx)) === original, { lang: await currentLang(ctx) })
  },
}

export const NARROW_25: Scenario = {
  id: 'UEV-15',
  title: '窄栏（键盘地板 25% 比例）：pptx + PDF 两腿——页码/缩放/关闭 rect 非零且不出内框，可真实点击；页码胶囊 aria 承载完整页码（partial：窄档两档在键盘可达域之外，见 EVIDENCE §5）',
  unit: 'U4',
  // 首跑降档（UEV-10 先例）：the plan's「240px 地板 + 窄档两档」在本 harness
  // 无法成立——产品的键盘地板是 RATIO 钳制（CANVAS_PANE_MIN_RATIO = 0.25，
  // 1440 窗口 = 360px；canvas-pane.ts 的 restore 也按带钳制），更窄的窗口
  // 直接触发 POO-398 让位链把右栏整个收起（1080px 实测：toast「空间不足：
  // 右侧栏已收起」+ pane width=1，证据在本场景 UEV-15-fold-demo）。因此
  // 「胶囊去掉「/ N」（<320）」与「缩放 mini（<280）」两档在真实键鼠可达域
  // 之外；两档规则本身的组件级覆盖在 PdfPagedViewer/OfficePreview.isolated
  // 的 240/306/360 rect 模型里。本场景保留并真跑可达子集（地板 + 全控件
  // rect + 真实点击 + aria 胶囊），partial 不进默认集，显式
  // POO449_SCENARIOS=UEV-15 运行。
  status: 'partial',
  async run(ctx) {
    await openFileTab(ctx, `${ctx.workspace}/fixtures/${FIXTURE_PPTX}`)
    await waitFor(ctx, '[data-testid="office-page-indicator"]')

    // ── drive the pane to its REAL keyboard floor with REAL sash keys ─────
    ctx.check('UEV-15 步骤：聚焦分隔条', await ctx.js<boolean>(`(() => {
      const sash = document.querySelector('[role="separator"][aria-orientation="vertical"]')
      if (!sash) return false
      ;(sash).focus()
      return document.activeElement === sash
    })()`), null)
    // 首跑修正: the sash handler reads widthRatio from its render closure —
    // keypresses fired faster than React re-renders all step from the SAME
    // stale ratio (首跑实测：90 连按只收到 ~454px). Wait for the width to
    // actually DECREASE after each real press so the next press reads a
    // fresh closure, then let the resize settle before the floor assertion.
    let presses = 0
    let prevWidth = (await paneProbe(ctx)).width
    for (let i = 0; i < 120 && prevWidth > 364; i++) {
      await pressChord(ctx, { key: 'ArrowLeft' })
      presses += 1
      const target = prevWidth
      await ctx.until(async () => (await paneProbe(ctx)).width < target, 3000).catch(() => {})
      const now = (await paneProbe(ctx)).width
      if (now < prevWidth) prevWidth = now
    }
    // Let the last resize (and any width animation) fully settle.
    await ctx.until(async () => {
      const a = (await paneProbe(ctx)).width
      await new Promise(r => setTimeout(r, 250))
      const b = (await paneProbe(ctx)).width
      return a === b && a <= 364
    }, 8000).catch(() => {})
    const floorWidth = (await paneProbe(ctx)).width
    ctx.evidence('UEV-15-floor', { presses, floorWidth })
    ctx.check('UEV-15：右栏到达键盘地板（0.25 比例钳制 × 1440 = 360px）', floorWidth >= 356 && floorWidth <= 364, { floorWidth, presses })
    await ctx.capture('UEV-15-narrow-pane')

    // ── every remaining control keeps a real, in-frame rect ───────────────
    // The inner frame = the pane minus the header's px-3; the assertion is
    // the PLAN's no-clip rule: rect non-zero AND right edge ≤ pane right.
    // POO-585: the viewer's own header (and its common.closeEsc close
    // button) does NOT render in the tabbed host — closing rides the tab
    // strip's ×; the row keeps page pill + zoom (icon toggles per the
    // toggleLabeled fix).
    const closeTitle = await ctx.js<string>(`window.__harness.t('common.closeEsc')`)
    const closeSel = `button[title="${closeTitle}"]`
    ctx.check('UEV-15：POO-585 头部关闭钮不渲染（页签 × 接管关闭）', (await domCount(ctx, closeSel)) === 0, { closeTitle })
    const probe = await ctx.js<Record<string, { width: number; height: number; right: number; paneRight: number } | null>>(`(() => {
      const pane = document.querySelector('[data-right-sidebar-pane="true"]')
      if (!pane) return {}
      const pr = pane.getBoundingClientRect()
      const out = {}
      for (const [name, sel] of Object.entries({
        pageIndicator: '[data-testid="office-page-indicator"]',
        zoom: '[data-testid="viewer-zoom"]',
        zoomOut: '[data-testid="viewer-zoom-out"]',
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
    // POO-585: the old office-header narrow tiers (toggles collapse <380px)
    // are gone — the row-2 layout ladder decides toggle visibility now. The
    // honest floor contract: WHATEVER the ladder renders is icon-only (no
    // text) and no-clip — the geometry checks above pin the rects.
    const thumbsTogglePresent = await domCount(ctx, '[data-testid="office-thumbs-toggle"]')
    const thumbsIconOnly = await ctx.js<boolean>(`(() => {
      const t = document.querySelector('[data-testid="office-thumbs-toggle"]')
      if (!t) return true
      return (t.textContent ?? '').trim().length === 0
    })()`)
    ctx.check('UEV-15：窄栏下开关由 POO-585 阶梯决定（渲染则纯图标）', thumbsIconOnly, { thumbsTogglePresent })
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
    // at the keyboard floor every remaining control keeps a real rect and
    // takes a real click. （窄档两档断言见场景头注：键盘可达域之外，partial。）
    await openFileTab(ctx, `${ctx.workspace}/fixtures/${FIXTURE_PDF_60P}`)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    // 结案复查改4: pdf-viewer's testid already exists on the lazy PLACEHOLDER
    // — the real mount signal is the header's controlled page input (UEV-05
    // waits on the same). Without it the rect probe reads null — a
    // timing-dependent false failure.
    await waitFor(ctx, '[data-testid="pdf-page-input"]')
    // 首跑修正: the pane width can still be settling (the resize animation
    // trails the tab switch) — wait it back to the floor before the probes.
    await ctx.until(async () => {
      const a = (await paneProbe(ctx)).width
      await new Promise(r => setTimeout(r, 250))
      const b = (await paneProbe(ctx)).width
      return a === b && a >= 356 && a <= 364
    }, 10000)
    const pdfFloorWidth = (await paneProbe(ctx)).width
    ctx.check('UEV-15(pdf)：打开 PDF 页签后右栏仍在地板宽', pdfFloorWidth >= 356 && pdfFloorWidth <= 364, { pdfFloorWidth })
    await ctx.capture('UEV-15-pdf-narrow-pane')

    // REAL rects: every remaining control non-zero and inside the pane.
    // POO-585: the PDF header's close button is likewise gone (tab × owns
    // closing) — the row keeps page pill + zoom only.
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

    // The pill's accessible name carries the FULL 「N / M」 text.
    const pdfPillAria = await ctx.js<string | null>(`document.querySelector('[data-testid="pdf-page-input"]')?.parentElement?.getAttribute('aria-label') ?? null`)
    ctx.check('UEV-15(pdf)：页码胶囊 aria-label 承载完整页码文本', Boolean(pdfPillAria && pdfPillAria.length > 0), { pdfPillAria })

    // REAL clicks: the narrow header stays fully operable at the floor.
    ctx.check('UEV-15(pdf) 步骤：真实点击 › 下一页', await clickVisibleReal(ctx, '[data-testid="pdf-next"]'), null)
    await ctx.until(async () => {
      const page = await ctx.js<number | null>(`(() => {
        const el = document.querySelector('[data-testid="pdf-page-input"]')
        return el ? (Number(el.value) || null) : null
      })()`)
      return page === 2
    }, 8000)
    ctx.check('UEV-15(pdf) 步骤：真实点击缩放 −（窄栏下仍可点）', await clickVisibleReal(ctx, '[data-testid="viewer-zoom-out"]'), null)
    // POO-585: the header close is gone — closing rides the TAB strip's ×
    // (the active tab's own inner button, the same positional contract the
    // poo265 strip suite pins). The PDF tab closes; the PPT tab (still open)
    // becomes active and the pane stays live for the fold demo below.
    ctx.check('UEV-15(pdf) 步骤：真实点击页签 × 关闭（POO-585 关闭口径）', await clickVisibleReal(ctx, '[data-testid="browser-area-tab-strip"] [role="tab"][aria-selected="true"] button:last-of-type'), null)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile === false, 10000).catch(() => {})

    // 首跑收尾: the floor ratio persists in the profile's localStorage —
    // resetBetweenScenarios restores the SIZE but not the ratio, so widen
    // the pane back off the floor first (real sash keys, same settle
    // discipline) before the fold demo below.
    ctx.check('UEV-15 收尾：重新聚焦分隔条', await ctx.js<boolean>(`(() => {
      const sash = document.querySelector('[role="separator"][aria-orientation="vertical"]')
      if (!sash) return false
      ;(sash).focus()
      return document.activeElement === sash
    })()`), null)
    {
      let prevWidth = (await paneProbe(ctx)).width
      for (let i = 0; i < 40 && prevWidth < 480; i++) {
        await pressChord(ctx, { key: 'ArrowRight' })
        const target = prevWidth
        await ctx.until(async () => (await paneProbe(ctx)).width > target, 3000).catch(() => {})
        const now = (await paneProbe(ctx)).width
        if (now > prevWidth) prevWidth = now
      }
    }

    // ── partial 证据：窄档两档在键盘可达域之外的实况记录（RECORD，非门禁）──
    // 把窗口压到 1080px：POO-398 让位链直接把右栏收起（toast + pane width=1
    // 的截图/探针进证据），恢复 1440 后结束。下一场景的 openFileTab 会按
    // 持久化 ratio 重新展开右栏（本场景 PDF 腿已实证）。
    ctx.host.setSize(1080, 841)
    await new Promise(r => setTimeout(r, 1200))
    const foldedPane = await paneProbe(ctx)
    const toastsAfterFold = await toasts(ctx)
    await ctx.capture('UEV-15-fold-demo')
    ctx.evidence('UEV-15-narrow-tier-gap', {
      keyboardFloor: { formula: 'CANVAS_PANE_MIN_RATIO(0.25) × 1440', px: floorWidth },
      pillTierThreshold: '<320px (pill drops 「/ N」)',
      miniTierThreshold: '<280px (zoom mini −/+ only)',
      foldAt1080: { pane: foldedPane, toasts: toastsAfterFold },
      note: '键盘地板 = 0.25 比例钳制（360px @1440），restore 也按带钳制（canvas-pane.ts canvasPaneStoredWidthRatio）；更窄窗口触发 POO-398 让位链收起右栏（本 fold demo）。两档阈值 <320/<280 在任何「右栏保持打开」的窗口尺寸下都不可达——「胶囊去总数」最接近的窗口带（~1240-1276 → 地板 310-319）也压着让位链的聊天宽度下限，脆弱且不构成稳定口径。两档规则的组件级覆盖在 isolated rect 模型（240/306/360）。',
    })
    ctx.host.setSize(1440, 900)
    await new Promise(r => setTimeout(r, 600))
  },
}
