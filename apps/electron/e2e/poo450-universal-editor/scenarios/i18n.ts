/**
 * UEE-14 的 i18n 收口 — the editor chrome in the seven-language harness lanes.
 * setLang('en'): every editor surface's rendered text equals t(key) and
 * carries NO CJK residue. setLang('ja'): rendered text equals t(key) (the
 * equality catches zh-Hans residue — the ja copy differs from zh-Hans on the
 * sampled keys). zh-Hans is restored at the end. The mini input placeholder,
 * the quiet marker, the result/review/compare cards and the save chip are the
 * sampled surface set.
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  openFileTab,
  waitFor,
  waitForFileTab,
  clickSelectorReal,
  clickVisibleSelectorReal,
  selectViaKeyboard,
  typeRealText,
  pressChord,
  settle,
  domCount,
  domText,
  setLang,
  currentLang,
  translate,
  injectResult,
  saveState,
} from './helpers'

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

export const EDITOR_I18N_LANGS: Scenario = {
  id: 'UEE-14-I18N',
  title: 'i18n 收口：setLang(en|ja) 编辑器界面渲染文本 = t(key)；en 无 CJK 残留',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')

    // ── en lane ──
    await setLang(ctx, 'en')
    await ctx.until(async () => (await currentLang(ctx)) === 'en')
    await settle(ctx, 800)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 400)

    const placeholder = await ctx.js<string | null>(`document.querySelector('[data-file-editor-mini-input] textarea')?.getAttribute('placeholder') ?? null`)
    const wantPlaceholder = await translate(ctx, 'fileEditor.input.placeholder')
    ctx.check('en: mini input placeholder not pre-rendered while idle (idle stays clean)', placeholder === null, placeholder)

    // A real selection opens the card; the placeholder must be the en copy.
    // 首跑修正（韧性）: right after the language flip the editor face
    // re-renders and the first selection can be wiped before the card
    // opens — retry the click+select (bounded) until the card is up.
    await ctx.until(async () => {
      await clickVisibleSelectorReal(ctx, '[data-testid="markdown-file-editor"] p').catch(() => false)
      await settle(ctx, 300)
      await selectViaKeyboard(ctx, { down: 1 })
      await settle(ctx, 300)
      return ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="file-editor-mini-input"]'))`)
    }, 15000).catch(() => {})
    // TEMP-DEBUG: why did the card not open?
    await ctx.evidence('UEE-14I18N-dbg-select', await ctx.js<unknown>(`(() => ({
      lang: window.__harness.lang(),
      editorMounted: Boolean(document.querySelector('[data-testid="markdown-file-editor"]')),
      pRect: (() => { const p = document.querySelector('[data-testid="markdown-file-editor"] p'); if (!p) return null; const r = p.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } })(),
      inner: [window.innerWidth, window.innerHeight],
      selCount: window.getSelection()?.rangeCount ?? -1,
      selText: (window.getSelection()?.toString() ?? '').slice(0, 40),
      active: document.activeElement?.tagName ?? null,
      lang_: document.documentElement.lang ?? null,
    }))()`))
    const cardPlaceholder = await ctx.js<string | null>(`document.querySelector('[data-file-editor-mini-input] textarea')?.getAttribute('placeholder') ?? null`)
    ctx.check('en: card placeholder = t(fileEditor.input.placeholder)', cardPlaceholder === wantPlaceholder, { cardPlaceholder, wantPlaceholder })
    ctx.check('en: card placeholder carries no CJK', !CJK_RE.test(cardPlaceholder ?? ''), cardPlaceholder)

    // Inject an applied event → quiet marker + result card + compare panel in
    // the en lane; every sampled text equals t(key) and has no CJK.
    await injectResult(ctx, {
      path,
      status: 'applied',
      toolUseId: 'uee14-i18n',
      changes: [
        { id: 'i18n-rec-1', anchor: { kind: 'text', line: 3, col: 1 }, before: 'alpha', after: 'alpha2', op: 'replace-text', locate: { line: 3 } },
        { id: 'i18n-rec-2', anchor: { kind: 'text', line: 4, col: 1 }, before: 'bravo', after: 'bravo2', op: 'replace-text', locate: { line: 4 } },
      ],
    })
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-quiet-marker"]')) > 0)
    // POO-585 (plan §2.3): in the tabbed host the marker may render COMPACT
    // (badge + bare count); the full localized copy then rides the accessible
    // name. Sample BOTH: the aria name must equal t(key) with no CJK, the
    // visible span must be the full copy OR the compact bare count.
    const quietAria = await ctx.js<string | null>(`document.querySelector('[data-testid="file-editor-quiet-marker"]')?.getAttribute('aria-label') ?? null`)
    const wantQuiet = await translate(ctx, 'fileEditor.quiet.label', { count: 2 })
    const quietLabel = await domText(ctx, '[data-testid="file-editor-quiet-marker-label"]')
    const quietVisibleIsFullOrCount = quietLabel === wantQuiet || quietLabel === '2'
    ctx.check('en: quiet label = t(fileEditor.quiet.label) (aria; visible full 文案或紧凑计数)', quietAria === wantQuiet && quietVisibleIsFullOrCount, { quietAria, wantQuiet, quietLabel })
    ctx.check('en: quiet accessible name carries no CJK', !CJK_RE.test(quietAria ?? ''), quietAria)

    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0 || (await domCount(ctx, '[data-testid="file-editor-ai-result-card"]')) > 0)
    // 点开即清单 — open the review panel for the sampled copy.
    await clickSelectorReal(ctx, '[data-testid="file-editor-quiet-marker"]')
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0)
    const reviewTitle = await domText(ctx, '[data-testid="file-editor-ai-review-title"]')
    const wantReview = await translate(ctx, 'fileEditor.review.title', { count: 2 })
    const reviewHint = await ctx.js<string | null>(`(() => {
      const panel = document.querySelector('[data-testid="file-editor-ai-review-panel"]')
      const divs = panel?.querySelectorAll('div') ?? []
      for (const d of divs) { const t = (d.textContent ?? '').trim(); if (t.length > 10 && d.children.length === 0) return t }
      return null
    })()`)
    const wantHint = await translate(ctx, 'fileEditor.review.hint')
    ctx.check('en: review title = t(fileEditor.review.title)', reviewTitle === wantReview, { reviewTitle, wantReview })
    ctx.check('en: review hint = t(fileEditor.review.hint)', (reviewHint ?? '').includes(wantHint.slice(0, 12)), { reviewHint, wantHint })
    ctx.check('en: review panel carries no CJK', !CJK_RE.test(await ctx.js<string>(`document.querySelector('[data-testid="file-editor-ai-review-panel"]')?.textContent ?? ''`)), null)
    const undoAllText = await domText(ctx, '[data-testid="file-editor-ai-review-undo-all"]')
    const wantUndoAll = await translate(ctx, 'fileEditor.review.undoAll')
    ctx.check('en: 全部撤销 = t(fileEditor.review.undoAll)', undoAllText === wantUndoAll, { undoAllText, wantUndoAll })
    const okText = await domText(ctx, '[data-testid="file-editor-ai-review-ok"]')
    const wantOk = await translate(ctx, 'fileEditor.result.ok')
    ctx.check('en: 没问题 = t(fileEditor.result.ok)', okText === wantOk, { okText, wantOk })
    await ctx.capture('UEE-14-I18N-en')

    // The save chip in the en lane: type in the mini input then close it, or
    // drive the editor directly — the chip copy is the sampled key.
    await pressEscapeToCloseCard(ctx)
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 200)
    await typeRealText(ctx, 'i18n chip probe ')
    await ctx.until(async () => (await saveState(ctx)) === 'saved', 12000)
    const savedChip = await domText(ctx, '[data-testid="file-editor-save-status"]')
    const wantSaved = await translate(ctx, 'fileEditor.save.saved')
    ctx.check('en: save chip = t(fileEditor.save.saved)', savedChip === wantSaved, { savedChip, wantSaved })
    ctx.check('en: save chip carries no CJK', !CJK_RE.test(savedChip ?? ''), savedChip)
    await settle(ctx, 3600)

    // ── ja lane: the equality with t(key) catches zh-Hans residue (the ja
    //    copy differs on every sampled key). ──
    await setLang(ctx, 'ja')
    await ctx.until(async () => (await currentLang(ctx)) === 'ja')
    await settle(ctx, 800)
    // 首跑修正（韧性）: the language flip re-renders the face and wipes the
    // caret — click the paragraph back into focus before selecting, retrying
    // until the card is up (same as the en lane). Batch-order 首跑: after a
    // prior scenario's editor traffic the first selection can keep being
    // wiped — mirror the en lane's bounded catch (the placeholder checks
    // below still enforce the card really opened with the ja copy).
    await ctx.until(async () => {
      await clickVisibleSelectorReal(ctx, '[data-testid="markdown-file-editor"] p').catch(() => false)
      await settle(ctx, 300)
      await selectViaKeyboard(ctx, { down: 1 })
      await settle(ctx, 300)
      return ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="file-editor-mini-input"]'))`)
    }, 15000).catch(() => {})
    const jaPlaceholder = await ctx.js<string | null>(`document.querySelector('[data-file-editor-mini-input] textarea')?.getAttribute('placeholder') ?? null`)
    const wantJaPlaceholder = await translate(ctx, 'fileEditor.input.placeholder')
    ctx.check('ja: card placeholder = t(key) (zh-Hans residue would differ)', jaPlaceholder === wantJaPlaceholder, { jaPlaceholder, wantJaPlaceholder })
    ctx.check('ja: placeholder really is the ja copy (kana present)', /[ぁ-んァ-ヶ]/.test(jaPlaceholder ?? ''), jaPlaceholder)
    await pressEscapeToCloseCard(ctx)
    await ctx.capture('UEE-14-I18N-ja')

    // Restore zh-Hans for later scenarios.
    await setLang(ctx, 'zh-Hans')
    await ctx.until(async () => (await currentLang(ctx)) === 'zh-Hans')
    ctx.check('zh-Hans restored', true)
  },
}

/** Close the card with a REAL Esc through the input pipeline (the card owns
 * Esc — the textarea keeps focus after typing, so the key lands there). */
async function pressEscapeToCloseCard(ctx: Parameters<Scenario['run']>[0]): Promise<void> {
  const focused = await ctx.js<string | null>(`document.activeElement?.tagName?.toLowerCase() ?? null`)
  if (focused !== 'textarea') {
    await ctx.js<boolean>(`Boolean(document.querySelector('[data-file-editor-mini-input] textarea')?.focus())`)
    await settle(ctx, 150)
  }
  await pressChord(ctx, { key: 'Escape' })
  await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="file-editor-mini-input"]')) === false`))
}
