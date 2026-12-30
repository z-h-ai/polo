/**
 * POO-585 (U12 harness) — SBH-01/02/16/21/22/23/25: the two-row chrome on
 * every tab kind. Per kind (plan §4):
 * - two rows exist (tab strip + nav row, data-host=sidebar), the viewer's own
 *   header is GONE (the filename appears exactly ONCE — in the tab strip);
 * - the disappeared set counts 0 (browser-area-file-copy / standalone
 *   office-preview-fit-width / the format strip family);
 * - the row-2 source label carries the sub-state face:
 *   project = 「项目资料库 · vN」, local/missing = the folder NAME,
 *   entry/unbound = empty;
 * - SBH-22: PPT row 2 = thumbs + search toggles + page pill + merged zoom
 *   (the fit-width STANDALONE button stays gone); docx = merged zoom only;
 * - SBH-23: markdown read-only = outline toggle (headings) + ⋯;
 * - SBH-25: code/json copy-all rides the ⋯ menu (code-preview-copy testid
 *   transferred); the read-only JSON face mounts from a TRASHED project json
 *   asset (non-active ⇒ the direct-edit face yields) and copies the
 *   re-stringified document; two read-only code tabs switch back and forth
 *   (keyed remount, same-id copy-all handover) and the menu survives;
 *   plain-text editable row 2 = AI marker + transient save chip (sync chip
 *   is project-binding-only and stays hidden on local tabs).
 *
 * Run: POO585_SCENARIOS=SBH-01 bun apps/electron/e2e/poo585-sidebar-header/run.mjs
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_PDF_TOC,
  FIXTURE_PDF_60P,
  FIXTURE_PPTX,
  FIXTURE_DOCX,
  FIXTURE_MD,
  FIXTURE_HTML,
  FIXTURE_PNG,
  FIXTURE_JSON,
  FIXTURE_CODE,
  PROJECT_ASSET_IDS,
  openFileTab,
  openProjectAsset,
  openEntryTab,
  openUnboundTab,
  waitForFileTab,
  waitFor,
  settle,
  translate,
  twoRowProbe,
  domText,
  domCount,
  clickAt,
  clickVisibleSelectorReal,
  typeRealText,
  injectChangeRecords,
  setPaneWidth,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const WS_FIXTURES = (ctx: Ctx, name: string) => join(ctx.workspace, 'fixtures', name)

/** REAL click on the tab pill whose text/title carries `fileName` — the keyed
 * viewer chain remounts on every switch (FilePreviewPane key={path}); this is
 * the same-commit unmount+mount handover the deferred-clear ownership check
 * must survive. */
async function clickFileTab(ctx: Ctx, fileName: string): Promise<boolean> {
  const point = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const tab = Array.from(document.querySelectorAll('[data-testid="browser-area-tab-strip"] [role="tab"]'))
      .find(t => (t.textContent ?? '').includes(${JSON.stringify(fileName)}) || (t.getAttribute('title') ?? '').includes(${JSON.stringify(fileName)}))
    if (!tab) return null
    const r = tab.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!point) return false
  await clickAt(ctx, point.x, point.y)
  return true
}

/** Count how many times a name appears in the WINDOW text (the filename must
 * live ONLY in the tab strip — the removed viewer header used to repeat it). */
const fileNameCount = (ctx: Ctx, name: string) =>
  ctx.js<number>(`document.body.innerText.split(${JSON.stringify(name)}).length - 1`)

/** Row-2 child audit: every outlet child fully inside the row (no clip). */
const row2ClipAudit = (ctx: Ctx) =>
  ctx.js<{ clipped: number; children: number }>(`(() => {
    const row = document.querySelector('[data-testid="browser-area-nav-row"]')
    const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')
    if (!row) return { clipped: -1, children: -1 }
    const rr = row.getBoundingClientRect()
    const nodes = outlet ? Array.from(outlet.querySelectorAll('*')) : []
    let clipped = 0
    for (const el of nodes) {
      const r = el.getBoundingClientRect()
      if (r.width > 0 && (r.right > rr.right + 1 || r.left < rr.left - 1)) clipped++
    }
    return { clipped, children: nodes.length }
  })()`)

/** Shared two-row assertions for one tab kind (SBH-01/21 skeleton). */
async function assertTwoRows(ctx: Ctx, tag: string, opts: { fileName: string }) {
  const probe = await twoRowProbe(ctx)
  ctx.check(`${tag}: 第一行页签条存在`, probe.tabStrip, null)
  ctx.check(`${tag}: 第二行 nav row 存在（data-host=sidebar）`, probe.navRow && probe.navRowHost === 'sidebar', probe)
  const nameCount = await fileNameCount(ctx, opts.fileName)
  // ≤1 covers the strip's icon-only mode (≥6 tabs → the pill drops the text;
  // the invariant this protects is the GONE viewer header, whose badge used
  // to make the count ≥2).
  ctx.check(`${tag}: 文件名至多出现一次（查看器头部已消失）`, nameCount <= 1, { nameCount })
  ctx.check(`${tag}: 消失组 testid 全为 0`, Object.values(probe.disappeared).every(v => v === 0), probe.disappeared)
  const clip = await row2ClipAudit(ctx)
  ctx.check(`${tag}: 第二行控件无裁切`, clip.clipped === 0, clip)
}

/** The published copy-all item lives in the ⋯ menu: open the menu for real,
 * assert the transferred testid, click it, and compare the clipboard. The
 * expected value rides { prefix, length } so an 11MiB read-only fixture can
 * be verified without hauling the whole string through the bridge.
 *
 * Clipboard determinism (首跑实录 clip-diag): the attached file-tab view
 * HOLDS the document focus and a synthesized sendInputEvent click does not
 * restore it — Chromium rejects navigator.clipboard writes from an unfocused
 * document (NotAllowedError), so each attempt refocuses the host and polls
 * `document.hasFocus()` before clicking; a failed/rejected attempt retries
 * the whole menu cycle (the focus flaps right after a tab switch). The probe
 * write also invalidates any stale clipboard content from a previous run —
 * the match below can only come from THIS menu's copy. */
async function assertCopyAllInMenu(ctx: Ctx, tag: string, expected: { prefix: string; length: number }) {
  ctx.check(`${tag}: 顶部区域无独立复制按钮`, await ctx.js<number>(`Array.from(document.querySelectorAll('[data-testid="code-preview-copy"]')).filter(el => !el.closest('[data-simple-dropdown-item="true"]')).length`) === 0, null)
  const clipboardMatches = (): Promise<boolean> =>
    ctx.js<{ head: string; length: number } | null>(`navigator.clipboard.readText().then(t => ({ head: t.slice(0, 400), length: t.length })).catch(() => null)`).then(t =>
      Boolean(t) && t!.head === expected.prefix && t!.length === expected.length)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const suffix = attempt === 1 ? '' : `（第 ${attempt} 次尝试）`
    ctx.host.focus()
    ctx.host.webContents.focus()
    // 聚焦通常一拍就绪；个别时刻 view 反复抢焦点 —— 等不到也继续走（诊断
    // 记录 hasFocus，复制失败由重试循环兜住）。
    await ctx.until(async () => ctx.js<boolean>('document.hasFocus()'), 5000).catch(() => {})
    ctx.check(`${tag}: 步骤：真实点击「⋯」${suffix}`, await clickVisibleSelectorReal(ctx, '[data-testid="browser-area-file-menu"]'), null)
    await ctx.until(async () => (await domCount(ctx, '[data-testid="code-preview-copy"]')) >= 1, 6000)
    const menuDiag = await ctx.js<{ items: string[]; published: number }>(`(() => {
      const first = document.querySelector('[data-simple-dropdown-item="true"]')
      const menu = first ? first.closest('div.fixed.z-50') : null
      return {
        items: menu ? Array.from(menu.querySelectorAll('[data-simple-dropdown-item="true"]')).map(el => (el.textContent ?? '').trim()) : [],
        published: 0,
      }
    })()`)
    await ctx.capture(`${tag}-menu-open`)
    await ctx.evidence(`${tag}-menu-items`, menuDiag)
    ctx.check(`${tag}: 「复制全部」在「更多」菜单内${suffix}`, menuDiag.items.some(text => text.length > 0) && (await domCount(ctx, '[data-testid="code-preview-copy"]')) === 1, menuDiag)
    const clipDiag = await ctx.js<{ hasFocus: boolean; writeError: string | null }>(`(async () => ({
      hasFocus: document.hasFocus(),
      writeError: await navigator.clipboard.writeText('poo585-clip-probe').then(() => null).catch(e => String(e && e.name || e)),
    }))()`)
    await ctx.evidence(`${tag}-clip-diag`, clipDiag)
    ctx.check(`${tag}: 步骤：点击「复制全部」${suffix}`, await clickVisibleSelectorReal(ctx, '[data-testid="code-preview-copy"]'), null)
    const matched = await ctx.until(clipboardMatches, 8000).then(() => true).catch(() => false)
    if (matched) {
      ctx.check(`${tag}: 剪贴板 = 文件全文（前缀 + 长度）${suffix}`, true, null)
      // The rejected pre-retry write is EXPECTED (an unfocused document
      // rejects navigator.clipboard; the production helper logs it) — claim
      // the console errors so the runner's unclaimed-error gate does not
      // fail an otherwise green copy chain.
      ctx.claimConsoleErrors()
      return
    }
  }
  throw new Error(`${tag}: clipboard never matched the published copy-all after 3 attempts`)
}

export const TWO_ROWS_FILE_KINDS: Scenario = {
  id: 'SBH-01',
  title: '项目/本机文件两行同构：去查看器头部、文件名唯一、消失组 testid=0（全类型巡检）',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // ── SBH-01: project file (pdf) — 「项目资料库 · v2」 ──────────────────
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.toc)
    await waitForFileTab(ctx, FIXTURE_PDF_TOC)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await settle(ctx, 1200)
    const wantProject = await translate(ctx, 'browserArea.file.projectAddress', { version: 2 })
    let probe = await twoRowProbe(ctx)
    ctx.check('SBH-01: 项目页签两行（页签条 + nav row）', probe.tabStrip && probe.navRow, probe)
    ctx.check('SBH-01: 第二行来源 = 项目资料库 · v2', probe.sourceLabel === wantProject, { sourceLabel: probe.sourceLabel, wantProject })
    ctx.check('SBH-01: row2 outlet 存在', probe.row2Controls, probe)
    ctx.check('SBH-01: 页签悬停 title 无缓存路径且含文件名', !(probe.activeTabTitle ?? '').includes(ctx.workspace) && (probe.activeTabTitle ?? '').includes(FIXTURE_PDF_TOC), { title: probe.activeTabTitle })
    await assertTwoRows(ctx, 'SBH-01(pdf)', { fileName: FIXTURE_PDF_TOC })
    await ctx.capture('SBH-01-project-pdf-two-rows')

    // ── SBH-02: local file — 来源 = 所在文件夹名，悬停 title = 完整路径 ────
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_PDF_60P))
    await waitForFileTab(ctx, FIXTURE_PDF_60P)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await settle(ctx, 1000)
    probe = await twoRowProbe(ctx)
    ctx.check('SBH-02: 本机页签来源 = 所在文件夹名 (fixtures)', probe.sourceLabel === 'fixtures', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-02: 页签悬停 title = 文件名 + 完整路径', (probe.activeTabTitle ?? '').startsWith(FIXTURE_PDF_60P) && (probe.activeTabTitle ?? '').includes(ctx.workspace), { title: probe.activeTabTitle })
    await assertTwoRows(ctx, 'SBH-02(pdf)', { fileName: FIXTURE_PDF_60P })
    await ctx.capture('SBH-02-local-pdf-two-rows')

    // local image (SBH-01 kind patrol)
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_PNG))
    await waitForFileTab(ctx, FIXTURE_PNG)
    await waitFor(ctx, '[data-testid="browser-area-content-file"] img')
    await settle(ctx, 800)
    await assertTwoRows(ctx, 'SBH-01(image)', { fileName: FIXTURE_PNG })
    ctx.check('SBH-01(image): 合并缩放进第二行 outlet', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="viewer-zoom"]'))`), null)
    await ctx.capture('SBH-01-image-two-rows')

    // local markdown read-only (SBH-23: outline toggle + ⋯)
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_MD))
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="file-preview-pane"]')
    await settle(ctx, 1000)
    probe = await twoRowProbe(ctx)
    const outlineToggle = await domCount(ctx, '[data-testid="markdown-outline-toggle"]')
    ctx.check('SBH-23: 只读 markdown 第二行 = 大纲开关（有标题时）', outlineToggle === 1, { outlineToggle, sourceLabel: probe.sourceLabel })
    ctx.check('SBH-23: 大纲开关在第二行 outlet 内', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="markdown-outline-toggle"]'))`), null)
    ctx.check('SBH-23: markdown 第二行有「⋯」', await domCount(ctx, '[data-testid="browser-area-file-menu"]') === 1, null)
    await assertTwoRows(ctx, 'SBH-23(markdown)', { fileName: FIXTURE_MD })
    await ctx.capture('SBH-23-markdown-outline-two-rows')

    // local html (rendered document) — WYSIWYG face + html source toggle in row 2
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_HTML))
    await waitForFileTab(ctx, FIXTURE_HTML)
    await settle(ctx, 1000)
    await assertTwoRows(ctx, 'SBH-01(html)', { fileName: FIXTURE_HTML })
    await ctx.capture('SBH-01-html-two-rows')
  },
}

export const TWO_ROWS_OFFICE_PATROL: Scenario = {
  id: 'SBH-22',
  title: 'PPT 第二行 = 缩略图/搜索开关 + 页码胶囊 + 合并缩放（无独立适合宽度）；Word 第二行 = 合并缩放',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // ── docx: Word 第二行 = 合并缩放 ─────────────────────────────────────
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_DOCX))
    await waitForFileTab(ctx, FIXTURE_DOCX)
    await waitFor(ctx, '[data-testid="office-preview"]')
    await settle(ctx, 2500)
    ctx.check('SBH-22: docx 第二行合并缩放在 outlet 内', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="viewer-zoom"]'))`), null)
    ctx.check('SBH-22: docx 第二行无页码胶囊/缩略图开关', await domCount(ctx, '[data-testid="office-page-indicator"]') === 0 && await domCount(ctx, '[data-testid="office-thumbs-toggle"]') === 0, null)
    await assertTwoRows(ctx, 'SBH-22(docx)', { fileName: FIXTURE_DOCX })
    await ctx.capture('SBH-22-docx-two-rows')

    // ── pptx: 页码胶囊 + 开关 + 合并缩放，无独立适合宽度 ──────────────────
    await openFileTab(ctx, WS_FIXTURES(ctx, FIXTURE_PPTX))
    await waitForFileTab(ctx, FIXTURE_PPTX)
    await waitFor(ctx, '[data-testid="office-preview"]')
    await settle(ctx, 2500)
    // 审查修正后的单调行为：430 默认宽 = 缩略图 + 搜索 + 完整页码（含 / N）
    // + 完整缩放（toggleLabeled 恒图标，页码总数不再在 430 被误藏）。
    await setPaneWidth(ctx, 430)
    await settle(ctx, 800)
    const pillDiag = await ctx.js<{ pillText: string; paneWidth: number; rowWidth: number; caps: unknown; stage: unknown }>(`(() => {
      const pill = document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="office-page-indicator"]')
      const pane = document.querySelector('[data-right-sidebar-pane="true"]')
      return {
        pillText: pill ? (pill.textContent ?? '') : '(no pill)',
        paneWidth: pane ? Math.round(pane.getBoundingClientRect().width) : -1,
        rowWidth: (() => { const r = document.querySelector('[data-testid="browser-area-chrome"]'); return r ? Math.round(r.getBoundingClientRect().width) : -1 })(),
        caps: null, stage: null,
      }
    })()`)
    await ctx.evidence('SBH-22-pptx-430-diag', pillDiag)
    ctx.check('SBH-22: pptx 430 宽页码胶囊带总数（N / M）', pillDiag.pillText.includes('/'), pillDiag)
    ctx.check('SBH-22: pptx 430 宽缩放为全量形态（有档位菜单键）', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="viewer-zoom-menu-toggle"]'))`), null)
    ctx.check('SBH-22: pptx 第二行页码胶囊在 outlet 内', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="office-page-indicator"]'))`), null)
    ctx.check('SBH-22: pptx 第二行缩略图/搜索开关在 outlet 内', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="office-thumbs-toggle"]'))`) && await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="office-search-toggle"]'))`), null)
    ctx.check('SBH-22: pptx 第二行合并缩放在 outlet 内', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="viewer-zoom"]'))`), null)
    const pptxStandalone = await ctx.js<number>(`document.querySelectorAll('[data-testid="office-preview-fit-width"]').length`)
    ctx.check('SBH-22: pptx 页码旁无独立「适合宽度」按钮', pptxStandalone === 0, { pptxStandalone })
    await assertTwoRows(ctx, 'SBH-22(pptx)', { fileName: FIXTURE_PPTX })
    await ctx.capture('SBH-22-pptx-two-rows')
  },
}

export const TWO_ROWS_SUBSTATES: Scenario = {
  id: 'SBH-16',
  title: '事实条目/找不到文件/无法预览（本机·项目）/未绑定 的第二行来源与「更多」',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // ── 事实条目: 第二行来源灰字为空，只有「更多」 ─────────────────────────
    await openEntryTab(ctx, 'fe-585-baseline', '编辑器验收口径')
    await waitForFileTab(ctx, '编辑器验收口径')
    await settle(ctx, 1000)
    let probe = await twoRowProbe(ctx)
    ctx.check('SBH-16: 条目页签两行存在', probe.tabStrip && probe.navRow, probe)
    ctx.check('SBH-16: 条目页签来源灰字为空', (probe.sourceLabel ?? 'x') === '', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-16: 条目页签有「⋯」触发器', await domCount(ctx, '[data-testid="browser-area-file-menu"]') === 1, null)
    await ctx.capture('SBH-16-entry-two-rows')

    // ── 找不到文件: 来源 = 所在文件夹灰字 + 「更多」（复制路径） ────────────
    await openFileTab(ctx, join(ctx.workspace, 'fixtures', 'missing-夹具-已删除.pdf'))
    await settle(ctx, 1200)
    probe = await twoRowProbe(ctx)
    ctx.check('SBH-16: missing 页签来源 = fixtures', probe.sourceLabel === 'fixtures', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-16: missing 页签仍有「⋯」', await domCount(ctx, '[data-testid="browser-area-file-menu"]') === 1, null)
    ctx.check('SBH-16: missing 两行仍同构', probe.tabStrip && probe.navRow, probe)
    await ctx.capture('SBH-16-missing-two-rows')

    // ── 无法预览（本机）: zip → 来源 = fixtures + ⋯ ──────────────────────
    await openFileTab(ctx, WS_FIXTURES(ctx, 'archive.zip'))
    await waitForFileTab(ctx, 'archive.zip')
    await settle(ctx, 1200)
    probe = await twoRowProbe(ctx)
    ctx.check('SBH-16: 本机无法预览来源 = fixtures', probe.sourceLabel === 'fixtures', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-16: 本机无法预览仍有「⋯」', await domCount(ctx, '[data-testid="browser-area-file-menu"]') === 1, null)
    await ctx.capture('SBH-16-unpreviewable-local-two-rows')

    // ── 无法预览（项目）: zip 项目文件 → 来源灰字 = 空（未绑定引用） + ⋯ ──
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.zip)
    await waitForFileTab(ctx, '打包产物.zip')
    await settle(ctx, 1200)
    probe = await twoRowProbe(ctx)
    // 严格口径（复查修正落地）：无法预览面不绑定本机副本，页签地址仍是
    // polo-ref:// 标记 → 未绑定引用来源 = 空灰字（与 SBH-24 同一条规则）。
    ctx.evidence('SBH-16-unpreviewable-project-label', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-16: 项目无法预览来源 = 空灰字（未绑定引用）', (probe.sourceLabel ?? '') === '', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-16: 项目无法预览仍有「⋯」', await domCount(ctx, '[data-testid="browser-area-file-menu"]') === 1, null)
    await ctx.capture('SBH-16-unpreviewable-project-two-rows')

    // ── SBH-24 (part): 未绑定引用页签来源为空 + 「⋯」仍在 ──────────────────
    await openUnboundTab(ctx)
    await settle(ctx, 1200)
    probe = await twoRowProbe(ctx)
    // 严格口径：未绑定引用 = 来源灰字为空（地址还是 polo-ref:// 标记，
    // mirror 的 state='project' 不再让它借「项目资料库」的脸）。
    ctx.evidence('SBH-24-unbound-label', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-24: 未绑定页签来源 = 空灰字', (probe.sourceLabel ?? '') === '', { sourceLabel: probe.sourceLabel })
    ctx.check('SBH-24: 未绑定页签仍有「⋯」', await domCount(ctx, '[data-testid="browser-area-file-menu"]') === 1, null)
    await ctx.capture('SBH-24-unbound-two-rows')
  },
}

export const TWO_ROWS_CODE_JSON_PLAIN: Scenario = {
  id: 'SBH-25',
  title: 'code/json 复制全部在「更多」且复制生效；纯文本可编辑第二行 = AI 标记 + 保存状态 + 同步状态',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // ── code 只读页签：「复制全部」在 ⋯ 菜单内（code-preview-copy testid
    //    迁移）。>10MiB 的只读 fixture 让直编辑面让位（editability 的
    //    FILE_EDITOR_READONLY_BYTES），只读 CodePreviewOverlay 才挂载并发布
    //    copy-all —— 本地小代码文件渲染的是纯文本可编辑面（poo450 直编辑）。──
    const { readFileSync } = await import('node:fs')
    const codePath = WS_FIXTURES(ctx, '大代码库-只读验收.ts')
    await openFileTab(ctx, codePath)
    await waitForFileTab(ctx, '大代码库-只读验收.ts')
    // 只读面装载 11MiB 文本需要真实时间（readFile + 高亮 + 装载）。
    await settle(ctx, 2500)
    const codeContent = readFileSync(codePath, 'utf8')
    await assertCopyAllInMenu(ctx, 'SBH-25(code)', { prefix: codeContent.slice(0, 400), length: codeContent.length })
    await ctx.capture('SBH-25-code-row2')

    // ── JSON 只读页签（复查 P0 复现路径）：回收站里的项目 json 资产 ————
    //    项目资产非 active（trashed）→ projectPolicy 裁定 directEditMode
    //    'none' → resolveDirectEditFace 让位 → 只读 JSONPreviewOverlay 真挂载
    //    并发布 copy-all（README 的「>10MiB JSON 超预算」偏差作废：读的是
    //    小 fixture，read-only 由资产状态决定，与体积无关）。复制目标是
    //    JSON.parse 后按 2 空格重新序列化的文档（与树的面板逐节点同形），
    //    不是源文本 —— 前缀/长度校验同时证明发布者是 JSON 面而非 code 兜底。
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.configJson)
    await waitForFileTab(ctx, FIXTURE_JSON)
    // 就绪等待：pcFetchProjectFile 落盘绑定 → 只读 JSON 树进 DOM（.w-rjv）。
    // 固定 settle 在慢绑定下会让菜单先于发布打开（首跑实录：绑定 ~4.2s，
    // 菜单诊断只看到「在文件页中显示」）。
    await ctx.until(async () => (await domCount(ctx, '.w-rjv')) >= 1, 60000)
    await settle(ctx, 400)
    // 只读 JSON 树真的在（.w-rjv = @uiw/react-json-view 容器），可编辑面没来。
    const jsonTree = await domCount(ctx, '.w-rjv')
    ctx.check('SBH-25(json): 只读 JSON 树挂载（非 code 兜底/非可编辑面）', jsonTree === 1, { jsonTree })
    ctx.check('SBH-25(json): 纯文本可编辑面未挂载', await domCount(ctx, '[data-testid="plain-text-file-editor"]') === 0, null)
    const jsonText = readFileSync(WS_FIXTURES(ctx, FIXTURE_JSON), 'utf8')
    const normalizedJson = JSON.stringify(JSON.parse(jsonText), null, 2)
    await assertCopyAllInMenu(ctx, 'SBH-25(json)', { prefix: normalizedJson.slice(0, 400), length: normalizedJson.length })
    await ctx.capture('SBH-25-json-row2')

    // ── 两个只读 code 页签来回切换（复查 P1-B 同提交 key={path} 交接）——
    //    页签一 = 11MiB 本机只读 .ts（>FILE_EDITOR_READONLY_BYTES 只读）；
    //    页签二 = 回收站里的项目 小 .ts 资产（非 active → 直编辑面让位 →
    //    只读 CodePreviewOverlay，读 workspace 的示例代码.ts 小夹具 —— 与
    //    11MiB 页签同组件同 'copy-all' id，但重挂载廉价）。每次切换都在同
    //    一提交内卸载旧面 + 挂载新面；终态打开「⋯」并复制 = 新面的发布没
    //    被旧面的延迟清理抹掉，且剪贴板带的是当前页签的内容（id 不是所有权）。
    //    就绪等待串行化重挂载：ShikiCodeViewer 每次挂载都对全文跑
    //    codeToHtml（11MiB 一次数十秒），盲等会让多次高亮并发堆积、渲染
    //    进程假死（首跑实录：SBH-25(switch) 卡死到 300s 场景超时）。
    const smallCodePath = WS_FIXTURES(ctx, FIXTURE_CODE)
    const smallCodeContent = readFileSync(smallCodePath, 'utf8')
    // 两个只读 code 夹具内容不同 —— 终态剪贴板的「前缀 + 长度」校验钉住
    // 幸存的发布是当前页签的（id 相同 ≠ 内容相同）。
    ctx.check('SBH-25(switch): 两个只读 code 夹具可区分', smallCodeContent.length !== codeContent.length && smallCodeContent.slice(0, 400) !== codeContent.slice(0, 400), { a: codeContent.length, b: smallCodeContent.length })
    await openProjectAsset(ctx, PROJECT_ASSET_IDS.codeTs)
    await waitForFileTab(ctx, FIXTURE_CODE)
    await ctx.until(async () => (await domCount(ctx, 'pre.shiki')) >= 1, 60000)
    const switchToTab = async (tabName: string) => {
      ctx.check(`SBH-25(switch): 步骤：切回「${tabName}」`, await clickFileTab(ctx, tabName), null)
      // 只读 code 面的就绪 = shiki 高亮产物进 DOM（pre.shiki 只在高亮
      // 完成后出现）；就绪后再切下一刀，避免并发高亮堆积。
      await ctx.until(async () => (await domCount(ctx, 'pre.shiki')) >= 1, 90000)
      await settle(ctx, 600)
    }
    await switchToTab('大代码库-只读验收.ts') // 11MiB 重挂载（读全文 + 全文高亮）
    await switchToTab(FIXTURE_CODE) // 回到小只读 code 页签（交接后的幸存者）
    await assertCopyAllInMenu(ctx, 'SBH-25(switch)', { prefix: smallCodeContent.slice(0, 400), length: smallCodeContent.length })
    await ctx.capture('SBH-25-code-switch-row2')

    // ── 纯文本可编辑: 注入 2 条改动记录 → AI 标记出现 + 保存/同步芯片 ───────
    const path = WS_FIXTURES(ctx, '纯文本笔记.txt')
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, '纯文本笔记.txt')
    await waitFor(ctx, '[data-testid="plain-text-file-editor"]')
    await settle(ctx, 800)
    ctx.check('SBH-25: 纯文本可编辑面已挂载', await domCount(ctx, '[data-testid="plain-text-file-editor"]') === 1, null)
    await injectChangeRecords(ctx, path, [
      { id: 'rec-585-a', line: 1, before: '纯文本笔记', after: '纯文本笔记（修订）' },
      { id: 'rec-585-b', line: 2, before: '第二行', after: '第二行（更新）' },
    ])
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-quiet-marker"]')) === 1, 10000)
    ctx.check('SBH-25: AI 改动标记出现在第二行', true, null)
    ctx.check('SBH-25: AI 标记在 row2 outlet 内', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="file-editor-quiet-marker"]'))`), null)
    const wantQuiet = await translate(ctx, 'fileEditor.quiet.label', { count: 2 })
    const label = await domText(ctx, '[data-testid="file-editor-quiet-marker-label"]')
    ctx.check('SBH-25: 标记计数 = 2', label === wantQuiet, { label, wantQuiet })
    // 保存状态芯片是暂态的（保存中 300ms 揭示 / 已保存 3s 闪现 / 失败常驻）
    // —— 且 AI 注入的记录停在捕获相位，不触发自动落盘（SBH-12 首跑实录：
    // 芯片来自真实键入弄脏文件）。点进纯文本编辑区真实敲一个字符，等芯片
    // 出现再断言（SBH-12 同款 until-then-check 纪律）。
    ctx.check('SBH-25: 步骤：点进纯文本编辑区', await clickVisibleSelectorReal(ctx, '[data-testid="plain-text-editor-area"]'), null)
    await settle(ctx, 300)
    await typeRealText(ctx, 'x')
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-save-status"]')) >= 1, 10000)
    ctx.check('SBH-25: 保存状态芯片在第二行', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="file-editor-save-status"]'))`), null)
    // 同步状态芯片（复查更正口径）：SyncStatusChip 只在项目绑定的文件上渲染
    // —— hasProject 需要 FileEditorMount 的 options.project（本地文件页签
    // 从不携带），所以本机纯文本页签上该芯片恒为隐藏。原断言（要求出现）
    // 对本页签种类不可能成立，改为「不渲染」口径（项目侧芯片由 SBH-12/
    // 项目页签场景覆盖）。
    ctx.check('SBH-25: 同步状态芯片在本机页签不渲染（无项目绑定）', await domCount(ctx, '[data-testid="browser-area-row2-controls"] [data-testid="file-editor-sync-status"]') === 0, null)
    await ctx.capture('SBH-25-plain-text-row2')
  },
}
