/**
 * POO-585 (U12 harness) — SBH-08/19: the standalone (popout) window.
 *
 * SBH-08: the pop-out icon is the PICTURE-IN-PICTURE style (PictureInPicture2
 * glyph in the sidebar strip's row-end trio); the popped-out carrier renders
 * the SAME two rows (data-host=popout) and row 1 ends with ＋ + 放回主窗口.
 *
 * SBH-19: at the carrier's 480px minimum width the two rows stay usable —
 * the controls cluster yields but nothing clips (the row audit) and the
 * active file tab keeps a working 「⋯」.
 *
 * Run: POO585_SCENARIOS=SBH-08 bun apps/electron/e2e/poo585-sidebar-header/run.mjs
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_PDF_TOC,
  FIXTURE_MD,
  PROJECT_ASSET_IDS,
  openFileTab,
  openProjectAsset,
  waitForFileTab,
  waitFor,
  settle,
  popOut,
  popoutWindows,
  carrierJs,
  carrierCount,
  translate,
  domCount,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const WS_FIXTURES = (ctx: Ctx, name: string) => join(ctx.workspace, 'fixtures', name)

/** The sidebar's pop-out button: the strip's row-end trio, identified by its
 * localized aria-label (production copy is the target). */
async function popOutButtonInfo(ctx: Ctx): Promise<{ svgClass: string | null; aria: string | null }> {
  const label = await translate(ctx, 'browserArea.tabStrip.popOut')
  return ctx.js<{ svgClass: string | null; aria: string | null }>(`(() => {
    const wanted = ${JSON.stringify(label)}
    const btn = Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] button'))
      .find(b => b.getAttribute('aria-label') === wanted)
    if (!btn) return { svgClass: null, aria: null }
    return { svgClass: btn.querySelector('svg')?.getAttribute('class') ?? btn.querySelector('svg')?.getAttribute('data-lucide') ?? null, aria: btn.getAttribute('aria-label') }
  })()`)
}

export const POPOUT_TWO_ROWS: Scenario = {
  id: 'SBH-08',
  title: '弹出图标=画中画；独立窗口内两行同构；第一行末尾=＋与放回主窗口',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.toc)
    await waitForFileTab(ctx, FIXTURE_PDF_TOC)
    // The project tab binds (fetch → re-open → viewer) before the pdf renders;
    // the viewer only mounts for the ACTIVE tab — wait BEFORE opening the next
    // one (SBH-08 首跑实录: opening the md tab first left the toc viewer
    // unmounted and the wait starved).
    await waitFor(ctx, '[data-testid="pdf-viewer"]', 30000)
    await settle(ctx, 1000)
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_MD))
    await waitForFileTab(ctx, FIXTURE_MD)
    await settle(ctx, 1200)

    // ── 弹出图标 = 画中画（PictureInPicture2）─────────────────────────────
    const btn = await popOutButtonInfo(ctx)
    ctx.check('SBH-08: 弹出按钮存在（aria=localized）', Boolean(btn.aria), btn)
    ctx.check('SBH-08: 图标为 PictureInPicture2 画中画样式', (btn.svgClass ?? '').includes('lucide-picture-in-picture-2'), btn)

    // ── 弹出独立窗口：两行同构 + 末尾 ＋/放回 ──────────────────────────────
    await popOut(ctx)
    await ctx.until(async () => popoutWindows(ctx).length === 1, 20000)
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="browser-area-tab-strip"] [role="tab"]')) >= 2, 20000)
    await settle(ctx, 1500)
    const carrierRows = await carrierJs<{ strip: boolean; nav: boolean; navHost: string | null; returnBtn: boolean; newTab: boolean }>(ctx, `(() => {
      const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
      const nav = document.querySelector('[data-testid="browser-area-nav-row"]')
      return {
        strip: Boolean(strip),
        nav: Boolean(nav),
        navHost: nav ? nav.getAttribute('data-host') : null,
        returnBtn: Boolean(document.querySelector('[data-testid="browser-area-return-to-sidebar"]')),
        newTab: Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] button')).some(b => b.getAttribute('aria-label') === window.i18n ? false : Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] button')).filter(b => (b.getAttribute('aria-label') ?? '').length > 0).length > 0),
      }
    })()`)
    ctx.check('SBH-08: 独立窗口第一行页签条存在', carrierRows.strip, carrierRows)
    ctx.check('SBH-08: 独立窗口第二行 nav row 存在（data-host=popout）', carrierRows.nav && carrierRows.navHost === 'popout', carrierRows)
    ctx.check('SBH-08: 第一行末尾有「放回主窗口」', carrierRows.returnBtn, carrierRows)
    ctx.check('SBH-08: 第一行末尾有「＋」新建页签', await carrierJs<boolean>(ctx, `(() => {
      const buttons = Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] button'))
      return buttons.some(b => (b.querySelector('svg')?.getAttribute('class') ?? '').includes('lucide-plus'))
    })()`), null)
    await ctx.capture('SBH-08-carrier-two-rows')
    void domCount
  },
}

export const POPOUT_MIN_WIDTH: Scenario = {
  id: 'SBH-19',
  title: '独立窗口 480px 最小宽下两行可用不破版，「⋯」仍能打开',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_MD))
    await waitForFileTab(ctx, FIXTURE_MD)
    await settle(ctx, 1200)
    await popOut(ctx)
    await ctx.until(async () => popoutWindows(ctx).length === 1, 20000)
    await settle(ctx, 1500)

    // Clamp the carrier to its 480 minimum.
    const carrier = popoutWindows(ctx)[0]
    if (!carrier) throw new Error('SBH-19: no carrier window')
    carrier.setSize(480, 760)
    await settle(ctx, 900)
    const size = carrier.getSize()
    ctx.check('SBH-19: 载体宽度钳在 480 最小宽', size[0] <= 482, { width: size[0] })

    const state = await carrierJs<{ strip: boolean; nav: boolean; clipped: number; menuBtn: boolean; rowHeights: number[] }>(ctx, `(() => {
      const nav = document.querySelector('[data-testid="browser-area-nav-row"]')
      const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')
      let clipped = -1
      if (nav && outlet) {
        const rr = nav.getBoundingClientRect()
        clipped = 0
        for (const el of Array.from(outlet.querySelectorAll('*'))) {
          const r = el.getBoundingClientRect()
          if (r.width > 0 && (r.right > rr.right + 1 || r.left < rr.left - 1)) clipped++
        }
      }
      return {
        strip: Boolean(document.querySelector('[data-testid="browser-area-tab-strip"]')),
        nav: Boolean(nav),
        clipped,
        menuBtn: Boolean(document.querySelector('[data-testid="browser-area-file-menu"]')),
        rowHeights: [document.querySelector('[data-testid="browser-area-tab-strip"]'), nav].map(el => el ? Math.round(el.getBoundingClientRect().height) : -1),
      }
    })()`)
    ctx.check('SBH-19: 480px 下两行都在', state.strip && state.nav, state)
    ctx.check('SBH-19: 两行不破版（行高 ≤ 40）', state.rowHeights.every(h => h >= 0 && h <= 40), state)
    ctx.check('SBH-19: 第二行无裁切', state.clipped === 0, state)
    ctx.check('SBH-19: 「⋯」仍在（可用）', state.menuBtn, state)

    // ⋯ still opens at 480 (trusted DOM click inside the carrier).
    ctx.check('SBH-19: 步骤：点「⋯」', await carrierJs<boolean>(ctx, `(() => {
      const el = document.querySelector('[data-testid="browser-area-file-menu"]')
      if (!el) return false
      el.click()
      return true
    })()`), null)
    await ctx.until(async () => (await carrierCount(ctx, '[data-simple-dropdown-item="true"]')) >= 1, 6000)
    ctx.check('SBH-19: 480px 下「⋯」菜单可打开', (await carrierCount(ctx, '[data-simple-dropdown-item="true"]')) >= 1, null)
    await ctx.capture('SBH-19-carrier-480')
  },
}
