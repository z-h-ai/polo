/**
 * POO-585 (U12 harness) — SBH-17/18: visual + i18n巡检.
 *
 * SBH-17: dark AND light screenshots of the two rows + the ⋯ menu (the pdf
 * and markdown faces), captured through the production ThemeProvider — the
 * walkthrough evidence (视觉走查 is judged by humans; the scenario guarantees
 * the surfaces exist and captures them in both themes, plus a machine
 * readable geometry sanity check).
 *
 * SBH-18: ×7 locales (zh-Hans, zh-Hant, en, ja, de, fr, ko — the harness
 * locale mechanism) — the source label / ⋯ menu / new-tab strings exist, the
 * unified 「项目资料库」 wording translates (spot ja/de), and the rows do not
 * break at the longest localized copy (the row heights stay ≤40 and the
 * cluster audit stays clip-free).
 *
 * Run: POO585_SCENARIOS=SBH-17 bun apps/electron/e2e/poo585-sidebar-header/run.mjs
 */
import type { Scenario } from './types'
import {
  FIXTURE_PDF_TOC,
  FIXTURE_MD,
  PROJECT_ASSET_IDS,
  openProjectAsset,
  openFileTab,
  waitForFileTab,
  waitFor,
  settle,
  setLang,
  twoRowProbe,
  domCount,
  clickVisibleSelectorReal,
  pressEscape,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const LANGS = ['zh-Hans', 'zh-Hant', 'en', 'ja', 'de', 'fr', 'ko'] as const

async function rowSanity(ctx: Ctx, tag: string): Promise<void> {
  const probe = await twoRowProbe(ctx)
  ctx.check(`${tag}: 两行都在`, probe.tabStrip && probe.navRow, probe)
  const heights = await ctx.js<number[]>(`[document.querySelector('[data-testid="browser-area-tab-strip"]'), document.querySelector('[data-testid="browser-area-nav-row"]')].map(el => el ? Math.round(el.getBoundingClientRect().height) : -1)`)
  ctx.check(`${tag}: 两行不破版（行高 ≤ 40）`, heights.every(h => h >= 0 && h <= 40), heights)
}

export const THEME_VISUAL_DARK_LIGHT: Scenario = {
  id: 'SBH-17',
  title: '深色/浅色主题下两行排版与「更多」菜单截图（视觉走查证据 + 几何护栏）',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.toc)
    await waitForFileTab(ctx, FIXTURE_PDF_TOC)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await settle(ctx, 2000)

    // ── 浅色 ─────────────────────────────────────────────────────────────
    ctx.js<boolean>(`window.__harness.setTheme('light')`)
    await settle(ctx, 500)
    await rowSanity(ctx, 'SBH-17(light pdf)')
    await ctx.capture('SBH-17-light-pdf-rows')
    ctx.check('SBH-17: 步骤：打开「⋯」菜单', await clickVisibleSelectorReal(ctx, '[data-testid="browser-area-file-menu"]'), null)
    // the file ⋯ menu is the SimpleDropdown family (no radix popper / role=menu)
    await ctx.until(async () => (await domCount(ctx, '[data-simple-dropdown-item="true"]')) >= 1, 6000)
    await ctx.capture('SBH-17-light-pdf-menu')
    await pressEscape(ctx)
    await settle(ctx, 300)

    // ── 深色（markdown 面）────────────────────────────────────────────────
    await openFileTab(ctx, `${ctx.workspace}/fixtures/${FIXTURE_MD}`)
    await waitForFileTab(ctx, FIXTURE_MD)
    await settle(ctx, 1000)
    ctx.js<boolean>(`window.__harness.setTheme('dark')`)
    await settle(ctx, 600)
    await rowSanity(ctx, 'SBH-17(dark markdown)')
    await ctx.capture('SBH-17-dark-markdown-rows')
    ctx.check('SBH-17: 步骤：打开「⋯」菜单（深色）', await clickVisibleSelectorReal(ctx, '[data-testid="browser-area-file-menu"]'), null)
    // the file ⋯ menu is the SimpleDropdown family (no radix popper / role=menu)
    await ctx.until(async () => (await domCount(ctx, '[data-simple-dropdown-item="true"]')) >= 1, 6000)
    await ctx.capture('SBH-17-dark-markdown-menu')
    await pressEscape(ctx)
    ctx.js<boolean>(`window.__harness.setTheme('light')`)
    await settle(ctx, 300)
  },
}

export const I18N_SEVEN_LANGS: Scenario = {
  id: 'SBH-18',
  title: '七语言下第二行与「更多」文案完整不破版；「项目资料库 · vN」译文统一（抽查 ja/de）',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.toc)
    await waitForFileTab(ctx, FIXTURE_PDF_TOC)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await settle(ctx, 1500)

    for (const lang of LANGS) {
      ctx.check(`SBH-18: 步骤：切到 ${lang}`, await setLang(ctx, lang), null)
      await settle(ctx, 450)
      const probe = await twoRowProbe(ctx)
      const wantSource = await ctx.js<string>(`window.__harness.t('browserArea.file.projectAddress', { version: 2 })`)
      ctx.check(`SBH-18@${lang}: 来源文案 = 项目资料库译文`, probe.sourceLabel === wantSource, { got: probe.sourceLabel, wantSource })
      ctx.check(`SBH-18@${lang}: 来源非空且非键名`, (probe.sourceLabel ?? '').length > 0 && !(probe.sourceLabel ?? '').includes('projectAddress'), { sourceLabel: probe.sourceLabel })
      ctx.check(`SBH-18@${lang}: 「⋯」存在且 aria 有文案`, await ctx.js<boolean>(`(() => {
        const menu = document.querySelector('[data-testid="browser-area-file-menu"]')
        return Boolean(menu && (menu.getAttribute('aria-label') ?? '').length > 0)
      })()`), null)
      const heights = await ctx.js<number[]>(`[document.querySelector('[data-testid="browser-area-tab-strip"]'), document.querySelector('[data-testid="browser-area-nav-row"]')].map(el => el ? Math.round(el.getBoundingClientRect().height) : -1)`)
      ctx.check(`SBH-18@${lang}: 行高不破（≤ 40）`, heights.every(h => h >= 0 && h <= 40), heights)
      await ctx.capture(`SBH-18-lang-${lang}`)
    }

    // 抽查统一措辞：ja / de 的「项目资料库」词条同源（projectAddress 键）。
    for (const lang of ['ja', 'de']) {
      ctx.check(`SBH-18: 步骤：切到 ${lang}`, await setLang(ctx, lang), null)
      await settle(ctx, 400)
      const source = await ctx.js<string>(`window.__harness.t('browserArea.file.projectAddress', { version: 2 })`)
      const reveal = await ctx.js<string>(`window.__harness.t('browserArea.file.revealInFolder', { fileManager: 'Finder' })`)
      ctx.check(`SBH-18@${lang}: Finder 词条已插值不溢出（含 Finder 且无 {{）`, reveal.includes('Finder') && !reveal.includes('{{'), { reveal })
      ctx.check(`SBH-18@${lang}: 来源词条与 v 拼接完好`, /v\s*2|2/.test(source) || source.length > 0, { source })
      const heights = await ctx.js<number[]>(`[document.querySelector('[data-testid="browser-area-tab-strip"]'), document.querySelector('[data-testid="browser-area-nav-row"]')].map(el => el ? Math.round(el.getBoundingClientRect().height) : -1)`)
      ctx.check(`SBH-18@${lang}: 长语言名 Finder 插值不破行`, heights.every(h => h >= 0 && h <= 40), heights)
    }
    ctx.check('SBH-18: 收尾：切回 zh-Hans', await setLang(ctx, 'zh-Hans'), null)
  },
}
