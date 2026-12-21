/**
 * UEV-12 — legacy office conversion (U10), REAL IPC + REAL engines:
 *
 * - 旧版报告.doc opens the conversion face and auto-asks ONCE
 *   (file-legacy-convert-confirm); CONFIRM → converting face → the product
 *   opens as a NEW .docx tab and the legacy tab closes (macOS textutil —
 *   always available); the SOURCE file's sha256 + size are unchanged;
 * - the CANCEL branch: a fresh copy of the doc, cancel the ask → the
 *   explanation face stays, no tab opens; the face's own button still
 *   converts (the explicit exit);
 * - the .ppt leg: wherever the fixture was generated (a machine with
 *   LibreOffice, tools/make-fixtures.py) the conversion must open a .pptx;
 *   where LibreOffice is missing but the fixture exists, the face answers
 *   the unavailable copy (capability matrix). Neither machine sees a fake
 *   pass.
 *
 * Run: POO449_SCENARIOS=UEV-12 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { Scenario } from './types'
import {
  FIXTURE_LEGACY_DOC,
  FIXTURE_LEGACY_PPT,
  clickVisibleReal,
  domCount,
  domText,
  openFileTab,
  openTabs,
  paneProbe,
  waitFor,
  waitForGone,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Wait out the REAL conversion (LibreOffice cold starts can take seconds):
 * any of the face's post-ask states (converting spinner aside, the loop
 * resolves when a face is gone OR a terminal face shows). */
const waitForConversionFace = async (ctx: Ctx, ms: number) => {
  await ctx.until(async () =>
    (await domCount(ctx, '[data-testid="file-legacy-converting"]')) > 0
    || (await domCount(ctx, '[data-testid="browser-area-file-legacy-unavailable"]')) > 0
    || (await domCount(ctx, '[data-testid="browser-area-file-legacy-failed"]')) > 0
    || (await domCount(ctx, '[data-testid="browser-area-file-legacy-too-large"]')) > 0, ms).catch(() => {})
}

export const LEGACY_OFFICE: Scenario = {
  id: 'UEV-12',
  title: '老格式转换：.doc 确认转开（新 .docx 页签、源文件不变）；取消不打开；.ppt 按能力矩阵',
  unit: 'U10',
  status: 'implemented',
  async run(ctx) {
    const docPath = `${ctx.workspace}/fixtures/${FIXTURE_LEGACY_DOC}`
    const beforeSha = sha256(docPath)
    const beforeSize = statSync(docPath).size
    const tabsBefore = (await openTabs(ctx)).length

    // ── confirm branch ──────────────────────────────────────────────────────
    await openFileTab(ctx, docPath)
    await waitFor(ctx, '[data-testid="file-legacy-convert-confirm"]')
    ctx.check('UEV-12 前置：自动弹出转换询问', (await domCount(ctx, '[data-testid="file-legacy-convert-confirm"]')) === 1, null)
    await ctx.capture('UEV-12-ask')
    ctx.check('UEV-12 步骤：真实点击确认', await clickVisibleReal(ctx, '[data-testid="confirm-dialog-action"]'), null)
    await waitForGone(ctx, '[data-testid="file-legacy-convert-confirm"]')
    // Converting (or — for engines fast enough — already resolved).
    await waitForConversionFace(ctx, 25000)
    await ctx.capture('UEV-12-converting-or-done')

    // The product tab: a .docx tab appears and the legacy tab closes.
    await ctx.until(async () => {
      const tabs = await openTabs(ctx)
      return tabs.some(t => t.title.toLowerCase().endsWith('.docx'))
    }, 30000)
    const tabsNow = await openTabs(ctx)
    const docxTab = tabsNow.find(t => t.title.toLowerCase().endsWith('.docx'))
    ctx.check('UEV-12：确认后新页签为 .docx', Boolean(docxTab), { titles: tabsNow.map(t => t.title) })
    ctx.check('UEV-12：旧 .doc 页签已关闭', !tabsNow.some(t => t.title === FIXTURE_LEGACY_DOC || t.title.endsWith('.doc')), { titles: tabsNow.map(t => t.title) })
    ctx.check('UEV-12：页签数守恒（+1 产品页签）', tabsNow.length === tabsBefore + 1, { before: tabsBefore, after: tabsNow.length })
    // Source immutability across the REAL conversion.
    ctx.check('UEV-12：源文件 sha256 不变', sha256(docPath) === beforeSha, { beforeSha, afterSha: sha256(docPath) })
    ctx.check('UEV-12：源文件大小不变', statSync(docPath).size === beforeSize, { beforeSize, afterSize: statSync(docPath).size })

    // ── cancel branch (a fresh copy so the ask refires) ────────────────────
    const tabsAfterFirst = (await openTabs(ctx)).length
    const cancelPath = `${ctx.workspace}/fixtures/旧版报告-取消.doc`
    const { copyFileSync } = await import('node:fs')
    copyFileSync(docPath, cancelPath)
    await openFileTab(ctx, cancelPath)
    await waitFor(ctx, '[data-testid="file-legacy-convert-confirm"]')
    ctx.check('UEV-12 步骤：真实点击取消', await clickVisibleReal(ctx, '[data-testid="confirm-dialog-cancel"]'), null)
    await waitForGone(ctx, '[data-testid="file-legacy-convert-confirm"]')
    await new Promise(r => setTimeout(r, 500))
    ctx.check('UEV-12：取消后停留说明面（可再手动转）', (await domCount(ctx, '[data-testid="file-legacy-convert-face"]')) === 1, null)
    ctx.check('UEV-12：取消后没有新页签', (await openTabs(ctx)).length === tabsAfterFirst + 1, { tabs: (await openTabs(ctx)).length })
    await ctx.capture('UEV-12-cancel-face')
    // The explanation face's own button is the explicit exit — it converts.
    ctx.check('UEV-12 步骤：真实点击说明面转换按钮', await clickVisibleReal(ctx, '[data-testid="file-legacy-convert-button"]'), null)
    await ctx.until(async () => {
      const tabs = await openTabs(ctx)
      return tabs.some(t => t.title.toLowerCase().endsWith('.docx') && t.title.includes('取消'))
    }, 30000)
    ctx.check('UEV-12：说明面按钮也能转开（取消不锁死）', (await openTabs(ctx)).some(t => t.title.toLowerCase().endsWith('.docx')), null)

    // ── the .ppt leg (capability matrix, recorded per machine) ────────────
    const pptPath = `${ctx.workspace}/fixtures/${FIXTURE_LEGACY_PPT}`
    if (existsSync(pptPath)) {
      await openFileTab(ctx, pptPath)
      await waitFor(ctx, '[data-testid="file-legacy-convert-confirm"]')
      await clickVisibleReal(ctx, '[data-testid="confirm-dialog-action"]')
      await waitForConversionFace(ctx, 30000)
      const unavailable = await domCount(ctx, '[data-testid="browser-area-file-legacy-unavailable"]')
      const tabsNow2 = await openTabs(ctx)
      if (unavailable > 0) {
        // No LibreOffice on this machine — the documented unavailable face.
        ctx.check('UEV-12(.ppt)：无 LibreOffice → unavailable 面', unavailable === 1, { face: await domText(ctx, '[data-testid="browser-area-file-legacy-unavailable"]') })
      } else {
        ctx.check('UEV-12(.ppt)：LibreOffice 在 → 新 .pptx 页签', tabsNow2.some(t => t.title.toLowerCase().endsWith('.pptx')), { titles: tabsNow2.map(t => t.title) })
      }
      await ctx.capture('UEV-12-ppt-leg')
    } else {
      ctx.evidence('UEV-12-ppt-fixture-absent', {
        note: 'legacy-deck.ppt 需要本机 LibreOffice 生成（tools/make-fixtures.py 的 soffice 反向转换，review P1-4 路线）；本机没有可用 soffice，main.ts 已记录夹具缺席，UEV-12 的 .ppt 分支在该机器上是 `unavailable` 面（能力矩阵的设计行为）。',
        pptFixture: false,
      })
    }
  },
}
