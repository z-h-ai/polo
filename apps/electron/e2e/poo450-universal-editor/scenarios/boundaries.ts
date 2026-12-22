/**
 * UEE-23 — 视觉与边界: the 100MB render gate unchanged (the sparse 101MiB pdf
 * opens the 「文件过大」 face without any viewer/editor mount) and the 25%-
 * narrow file area keeps the mini input unclipped (card clamped inside the
 * area, width = min(400, area − 16), ratio recorded — poo449's 基线纪律:
 * mechanical containment is asserted, proportions are recorded honestly).
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  FIXTURE_GATE_PDF,
  openFileTab,
  waitFor,
  waitForFileTab,
  domCount,
  domText,
  clickSelectorReal,
  clickVisibleSelectorReal,
  pressChord,
  selectViaKeyboard,
  settle,
  translate,
  typeRealText,
  fileEditorNodes,
  focusMiniInputTextarea,
} from './helpers'

export const BOUNDARIES_GATE_AND_NARROW: Scenario = {
  id: 'UEE-23',
  title: '边界：101MiB pdf 走「文件过大」门（无查看器/编辑器挂载）；25% 窄宽小输入框不裁切',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    // ── The 100MB gate: stat BEFORE parse, zero editor mount on top. ──
    const gatePath = join(ctx.workspace, 'fixtures', FIXTURE_GATE_PDF)
    await openFileTab(ctx, gatePath)
    await waitForFileTab(ctx, FIXTURE_GATE_PDF)
    await waitFor(ctx, '[data-testid="browser-area-file-too-large"]')
    const gateText = await domText(ctx, '[data-testid="browser-area-file-too-large"]')
    const wantGate = await translate(ctx, 'browserArea.file.tooLarge')
    ctx.check('100MB gate face rendered with the localized copy', gateText?.includes(wantGate) === true, { gateText, wantGate })
    ctx.check('no markdown/plain editor mounted behind the gate', await domCount(ctx, '[data-testid="markdown-file-editor"]') === 0 && await domCount(ctx, '[data-testid="plain-text-file-editor"]') === 0, {})
    const gateNodes = await fileEditorNodes(ctx)
    const gateOverlays = gateNodes.filter(n => String(n.attr) !== 'data-file-editor-markdown-face' && String(n.attr) !== 'data-file-editor-plain-text-face')
    ctx.check('gate face carries zero editor overlay nodes', gateOverlays.length === 0, gateOverlays)
    await ctx.capture('UEE-23-gate')

    // ── The narrow-width case: shrink the window so the file area lands
    //    near 25% of the viewport, then open the mini input. ──
    const mdPath = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, mdPath)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    const originalSize = ctx.host.getSize()
    // 首跑修正（口径）: setSize(960) folds the pane outright — the POO-398
    // yield chain collapses the right sidebar at narrow window widths
    // (poo449 UEV-15 同款实测：toast「空间不足：右侧栏已收起」+ width=1) and
    // the mini input can never open. Narrow the pane with REAL sash keys
    // instead (each press waited out so the handler reads a fresh closure):
    // the 0.25 ratio floor at the 1440 window lands ≈360px ≈ the 25% the
    // assertion wants, and the pane stays open.
    ctx.check('UEE-23 步骤：聚焦分隔条', await ctx.js<boolean>(`(() => {
      const sash = document.querySelector('[role="separator"][aria-orientation="vertical"]')
      if (!sash) return false
      sash.focus()
      return document.activeElement === sash
    })()`), null)
    let prevWidth = await ctx.js<number>(`(() => { const p = document.querySelector('[data-right-sidebar-pane="true"]'); return p ? Math.round(p.getBoundingClientRect().width) : 0 })()`)
    for (let i = 0; i < 60 && prevWidth > 364; i++) {
      await pressChord(ctx, { key: 'ArrowLeft' })
      const target = prevWidth
      await ctx.until(async () => (await ctx.js<number>(`(() => { const p = document.querySelector('[data-right-sidebar-pane="true"]'); return p ? Math.round(p.getBoundingClientRect().width) : 0 })()`)) < target, 3000).catch(() => {})
      const now = await ctx.js<number>(`(() => { const p = document.querySelector('[data-right-sidebar-pane="true"]'); return p ? Math.round(p.getBoundingClientRect().width) : 0 })()`)
      if (now < prevWidth) prevWidth = now
    }
    await ctx.until(async () => {
      const a = await ctx.js<number>(`(() => { const p = document.querySelector('[data-right-sidebar-pane="true"]'); return p ? Math.round(p.getBoundingClientRect().width) : 0 })()`)
      await new Promise(r => setTimeout(r, 250))
      const b = await ctx.js<number>(`(() => { const p = document.querySelector('[data-right-sidebar-pane="true"]'); return p ? Math.round(p.getBoundingClientRect().width) : 0 })()`)
      return a === b && a <= 364
    }, 8000).catch(() => {})
    ctx.evidence('UEE-23-narrow-pane', { paneWidth: prevWidth })

    await clickVisibleSelectorReal(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 300)
    await selectViaKeyboard(ctx, { down: 1 })
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="file-editor-mini-input"]'))`))
    // 首跑修正 (UEE-04 同款): click-focus the textarea first — an unfocused
    // char event lands in the contentEditable, collapses the card's anchor
    // selection and closes the card before the probe.
    await focusMiniInputTextarea(ctx)
    await typeRealText(ctx, 'narrow width probe')
    await settle(ctx, 300)

    const geo = await ctx.js<{ areaWidth: number; areaHeight: number; windowWidth: number; cardWidth: number; withinArea: boolean; overflow: boolean } | null>(`(() => {
      const card = document.querySelector('[data-testid="file-editor-mini-input"]')
      const layer = document.querySelector('[data-file-editor-layer]')
      const area = layer?.parentElement
      if (!card || !area) return null
      const cr = card.getBoundingClientRect()
      const ar = area.getBoundingClientRect()
      return {
        areaWidth: Math.round(ar.width),
        areaHeight: Math.round(ar.height),
        windowWidth: window.innerWidth,
        cardWidth: Math.round(cr.width),
        withinArea: cr.left >= ar.left - 1 && cr.right <= ar.right + 1 && cr.top >= ar.top - 1 && cr.bottom <= ar.bottom + 1,
        overflow: cr.right > ar.right + 1 || cr.left < ar.left - 1,
      }
    })()`)
    ctx.check('narrow geometry probe found card + area', geo !== null, geo)
    if (geo) {
      const ratio = geo.areaWidth / geo.windowWidth
      void ctx.evidence('UEE-23-narrow-ratio', { ratio, ...geo })
      ctx.check('card clamped inside the narrow area (no clip)', geo.withinArea && !geo.overflow, geo)
      ctx.check('card width = min(400, area − 16) even when narrow', geo.cardWidth <= Math.min(400, geo.areaWidth - 16) + 1 && geo.cardWidth >= Math.min(400, geo.areaWidth - 16) - 24, { cardWidth: geo.cardWidth, areaWidth: geo.areaWidth })
      ctx.check('area ratio recorded (expect ≈25%; recorded honestly)', ratio > 0.1 && ratio < 0.6, { ratio })
    }
    await ctx.capture('UEE-23-narrow')
    // 首跑收尾: widen the pane back off the floor (the ratio persists in the
    // profile's localStorage) before restoring the window.
    await ctx.js<boolean>(`(() => { const sash = document.querySelector('[role="separator"][aria-orientation="vertical"]'); if (!sash) return false; sash.focus(); return true })()`)
    for (let i = 0; i < 20; i++) {
      const w = await ctx.js<number>(`(() => { const p = document.querySelector('[data-right-sidebar-pane="true"]'); return p ? Math.round(p.getBoundingClientRect().width) : 0 })()`)
      if (w >= 500) break
      await pressChord(ctx, { key: 'ArrowRight' })
      await settle(ctx, 250)
    }
    ctx.host.setSize(originalSize[0] ?? 1440, originalSize[1] ?? 900)
    await settle(ctx, 600)
  },
}
