/**
 * UEV-12 — legacy office conversion (U10), REAL IPC, engine per machine:
 *
 * 结案复查改3: the harness's fixture-file channel NOW carries the REAL
 * converter — main wires server-core's leaf `convertLegacyOfficeFile` (the
 * same engine chain the production CONVERT_LEGACY_OFFICE handler wraps:
 * LibreOffice → macOS textutil → SheetJS), exposed through the preload's
 * electronAPI as `convertLegacyOffice(path)`. Products land in the harness
 * workspace's legacy-office-converted/ dir; the source is only ever read.
 * On this harness the CONFIRM chain真跑: converting face → ok → new .docx
 * tab → the legacy tab closes (the close fires once the product open
 * resolves — the tab-count conservation reads only AFTER the legacy tab has
 * closed; reading before it races the old tab).
 *
 * The scenario still probes the channel and splits, because the branches are
 * machine capability, not fixtures:
 * - converter present (this harness): the full chain; the .ppt leg lands the
 *   documented unavailable face when LibreOffice is absent (textutil covers
 *   .doc only) or the new .pptx tab when it is present;
 * - no converter (a machine whose preload lacks the channel): CONFIRM → the
 *   product's NO-RESULT path — 结案复查改2: `!result` sets the failed face
 *   ONLY, it never toasts (the localized toast rides the has-result
 *   statuses); NO tab opens, the legacy tab STAYS, source untouched; the
 *   face's own button reaches the same failed face (取消不锁死 means the
 *   exit responds, not that a broken engine magically succeeds).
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

/** 首跑修正: the converted tab opens through browserArea.openFile — an AREA
 * tab (main-side truth = ctx.browserArea.list()), NOT a TabShell atom tab.
 * openTabs(ctx) (the TabShell atom) never lists it, so every tab assertion
 * here reads the area list for THIS session instead. */
const areaTabs = async (ctx: Ctx): Promise<Array<{ title: string; kind: string }>> => {
  const areas = await ctx.browserArea.list()
  return areas
    .filter(a => a.sessionId === ctx.session)
    .flatMap(a => a.tabs.map(t => ({ title: t.title, kind: t.kind })))
}

export const LEGACY_OFFICE: Scenario = {
  id: 'UEV-12',
  title: '老格式转换：.doc 确认 → 按转换通道能力分流（无通道=failed 面、不发 toast；有通道=真引擎链转开新 .docx 页签、旧页签关闭后守恒）；取消不打开；.ppt 同口径',
  unit: 'U10',
  status: 'implemented',
  async run(ctx) {
    const docPath = `${ctx.workspace}/fixtures/${FIXTURE_LEGACY_DOC}`
    const beforeSha = sha256(docPath)
    const beforeSize = statSync(docPath).size
    const tabsBefore = (await areaTabs(ctx)).length

    // 结案复查改3: this harness carries the REAL channel (fixture-file →
    // server-core's convertLegacyOfficeFile), so the probe answers TRUE here
    // and the full chain runs. The no-channel branch below stays for machines
    // whose preload lacks the channel — capability split, not a fixture skip.
    const hasConverter = await ctx.js<boolean>('Boolean(window.electronAPI?.convertLegacyOffice)')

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

    if (!hasConverter) {
      // No-channel reality: the face's NO-RESULT path (`!result` in
      // LegacyOfficeConvertFace.runConversion) — failed face ONLY, tabs
      // untouched, source intact. 结案复查改2: this branch NEVER toasts (the
      // toast fires only on has-result statuses) — assert the failed FACE's
      // copy instead of a toast that would never come.
      await ctx.until(async () => (await domCount(ctx, '[data-testid="browser-area-file-legacy-failed"]')) === 1, 15000)
      ctx.check('UEV-12（无转换通道）：确认后落到 failed 面（+重试/OS 退出口）', (await domCount(ctx, '[data-testid="browser-area-file-legacy-failed"]')) === 1, null)
      const failedTitle = await ctx.js<string>(`window.__harness.t('browserArea.file.legacy.failedTitle')`)
      const failedBody = await ctx.js<string>(`window.__harness.t('browserArea.file.legacy.failedBody')`)
      const failedFaceText = await domText(ctx, '[data-testid="browser-area-file-legacy-failed"]')
      ctx.check(
        'UEV-12（无转换通道）：failed 面文案为 failedTitle + failedBody（!result 分支只置面、不发 toast）',
        Boolean(failedFaceText && failedFaceText.includes(failedTitle) && failedFaceText.includes(failedBody)),
        { failedTitle, failedBody, failedFaceText: failedFaceText?.slice(0, 200) },
      )
      const tabsNow = await areaTabs(ctx)
      ctx.check('UEV-12（无转换通道）：没有新 .docx 页签', !tabsNow.some(t => t.title.toLowerCase().endsWith('.docx')), { titles: tabsNow.map(t => t.title) })
      ctx.check('UEV-12（无转换通道）：旧 .doc 页签保留', tabsNow.some(t => t.title === FIXTURE_LEGACY_DOC || t.title.endsWith('.doc')), { titles: tabsNow.map(t => t.title) })
      ctx.check('UEV-12（无转换通道）：页签数不变', tabsNow.length === tabsBefore + 1, { before: tabsBefore, after: tabsNow.length })
      ctx.check('UEV-12（无转换通道）：源文件 sha256 不变', sha256(docPath) === beforeSha, { beforeSha, afterSha: sha256(docPath) })
      ctx.check('UEV-12（无转换通道）：源文件大小不变', statSync(docPath).size === beforeSize, { beforeSize, afterSize: statSync(docPath).size })
    } else {
      // Converter present: the full chain. 页签守恒在旧页签关闭之后再读
      // （复查修正的竞态：openProduct resolve 后才 closeTab）。
      await ctx.until(async () => (await areaTabs(ctx)).some(t => t.title.toLowerCase().endsWith('.docx')), 30000)
      // The product tab opens first; the legacy tab's close rides the SAME
      // resolution — wait it out before any count is read.
      await ctx.until(async () => !(await areaTabs(ctx)).some(t => t.title === FIXTURE_LEGACY_DOC || t.title.endsWith('.doc')), 15000)
      const tabsNow = await areaTabs(ctx)
      const docxTab = tabsNow.find(t => t.title.toLowerCase().endsWith('.docx'))
      ctx.check('UEV-12：确认后新页签为 .docx', Boolean(docxTab), { titles: tabsNow.map(t => t.title) })
      ctx.check('UEV-12：旧 .doc 页签已关闭', !tabsNow.some(t => t.title === FIXTURE_LEGACY_DOC || t.title.endsWith('.doc')), { titles: tabsNow.map(t => t.title) })
      ctx.check('UEV-12：页签数守恒（+1 产品页签）', tabsNow.length === tabsBefore + 1, { before: tabsBefore, after: tabsNow.length })
      ctx.check('UEV-12：源文件 sha256 不变', sha256(docPath) === beforeSha, { beforeSha, afterSha: sha256(docPath) })
      ctx.check('UEV-12：源文件大小不变', statSync(docPath).size === beforeSize, { beforeSize, afterSize: statSync(docPath).size })
    }

    // ── cancel branch (a fresh copy so the ask refires) ────────────────────
    const tabsAfterFirst = (await areaTabs(ctx)).length
    const cancelPath = `${ctx.workspace}/fixtures/旧版报告-取消.doc`
    const { copyFileSync } = await import('node:fs')
    copyFileSync(docPath, cancelPath)
    await openFileTab(ctx, cancelPath)
    await waitFor(ctx, '[data-testid="file-legacy-convert-confirm"]')
    ctx.check('UEV-12 步骤：真实点击取消', await clickVisibleReal(ctx, '[data-testid="confirm-dialog-cancel"]'), null)
    await waitForGone(ctx, '[data-testid="file-legacy-convert-confirm"]')
    await new Promise(r => setTimeout(r, 500))
    ctx.check('UEV-12：取消后停留说明面（可再手动转）', (await domCount(ctx, '[data-testid="file-legacy-convert-face"]')) === 1, null)
    ctx.check('UEV-12：取消后没有新页签', (await areaTabs(ctx)).length === tabsAfterFirst + 1, { tabs: (await areaTabs(ctx)).length })
    await ctx.capture('UEV-12-cancel-face')
    // The explanation face's own button is the explicit exit.
    ctx.check('UEV-12 步骤：真实点击说明面转换按钮', await clickVisibleReal(ctx, '[data-testid="file-legacy-convert-button"]'), null)
    if (hasConverter) {
      await ctx.until(async () => (await areaTabs(ctx)).some(t => t.title.toLowerCase().endsWith('.docx') && t.title.includes('取消')), 30000)
      ctx.check('UEV-12：说明面按钮也能转开（取消不锁死）', (await areaTabs(ctx)).some(t => t.title.toLowerCase().endsWith('.docx')), null)
    } else {
      // 无转换通道：explicit exit responds — the conversion attempt lands the
      // failed face again (no tab). 「取消不锁死」= 按钮有真实的去向。
      await ctx.until(async () => (await domCount(ctx, '[data-testid="browser-area-file-legacy-failed"]')) === 1, 15000)
      ctx.check('UEV-12（无转换通道）：说明面按钮也触发转换尝试（落到 failed 面，无新页签）', (await domCount(ctx, '[data-testid="browser-area-file-legacy-failed"]')) === 1 && !(await areaTabs(ctx)).some(t => t.title.toLowerCase().endsWith('.docx')), null)
    }

    // ── the .ppt leg (capability matrix, recorded per machine) ────────────
    const pptPath = `${ctx.workspace}/fixtures/${FIXTURE_LEGACY_PPT}`
    if (existsSync(pptPath)) {
      await openFileTab(ctx, pptPath)
      await waitFor(ctx, '[data-testid="file-legacy-convert-confirm"]')
      ctx.check('UEV-12(.ppt) 步骤：真实点击确认', await clickVisibleReal(ctx, '[data-testid="confirm-dialog-action"]'), null)
      await waitForConversionFace(ctx, 30000)
      // 复查修正的 spinner 竞态: the converting spinner resolving is NOT the
      // product tab being open (openProduct runs after the engine returns) —
      // on the converter path wait for the tab; otherwise the terminal face
      // is the answer.
      if (hasConverter) {
        await ctx.until(async () => {
          const tabs = await areaTabs(ctx)
          const unavailable = await domCount(ctx, '[data-testid="browser-area-file-legacy-unavailable"]')
          return tabs.some(t => t.title.toLowerCase().endsWith('.pptx')) || unavailable > 0
        }, 30000)
        const unavailable = await domCount(ctx, '[data-testid="browser-area-file-legacy-unavailable"]')
        const tabsNow2 = await areaTabs(ctx)
        if (unavailable > 0) {
          // No LibreOffice on this machine — the documented unavailable face.
          ctx.check('UEV-12(.ppt)：无 LibreOffice → unavailable 面', unavailable === 1, { face: await domText(ctx, '[data-testid="browser-area-file-legacy-unavailable"]') })
        } else {
          ctx.check('UEV-12(.ppt)：LibreOffice 在 → 新 .pptx 页签', tabsNow2.some(t => t.title.toLowerCase().endsWith('.pptx')), { titles: tabsNow2.map(t => t.title) })
        }
      } else {
        // 无转换通道：the failed face is the terminal answer (the LibreOffice
        // question cannot even be asked on this harness).
        await ctx.until(async () => (await domCount(ctx, '[data-testid="browser-area-file-legacy-failed"]')) === 1, 15000)
        ctx.check('UEV-12(.ppt)（无转换通道）：确认后落到 failed 面', (await domCount(ctx, '[data-testid="browser-area-file-legacy-failed"]')) === 1, null)
        ctx.evidence('UEV-12-ppt-no-channel', {
          note: '该机器的 preload/main 不携带 convertLegacyOffice（结案复查改3 后 harness 本体已接真实转换通道，此分支仅无通道机器可达）：.ppt 分支的产品答案是无通道 failed 面；LibreOffice 能力矩阵（unavailable 面 / 真转开）需要在携带通道的机器上跑（本 harness 即可，.ppt 夹具缺席时看 UEV-12-ppt-fixture-absent）。',
          pptFixture: true,
          hasConverter: false,
        })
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
