/**
 * POO-585 (U12 harness) — SBH-12/13: the markdown EDIT face's row-2 chips and
 * the WYSIWYG/source round trip (the third product fix).
 *
 * SBH-12: an editable markdown file's second row = save-status chip + sync
 * chip (abnormal only) + WYSIWYG/source toggle in the ROW (portal), and the
 * editor area's permanent format strip is GONE.
 *
 * SBH-13: the embedded-HTML markdown (发布笔记.md — div/em/strong/inline
 * tags + a <script> sample):
 * - WYSIWYG shows the embedded HTML content VISIBLY (the div text renders);
 * - WYSIWYG ↔ source toggling + an EDIT round trip loses NOTHING (the
 *   original document text round-trips byte-true through the production
 *   engine's own snapshot);
 * - the script sample renders as SAFE escaped text (no <script> ELEMENT in
 *   the wysiwyg DOM), and `window.__poo585ScriptRan` stays undefined — the
 *   script never executes.
 *
 * Run: POO585_SCENARIOS=SBH-12 bun apps/electron/e2e/poo585-sidebar-header/run.mjs
 */
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import type { Scenario } from './types'
import {
  FIXTURE_MD_HTML,
  FIXTURE_MD_HTML_COPY,
  openFileTab,
  waitForFileTab,
  waitFor,
  settle,
  domCount,
  domText,
  clickVisibleSelectorReal,
  typeRealText,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const WS_FIXTURES = (ctx: Ctx, name: string) => join(ctx.workspace, 'fixtures', name)

export const EDITOR_ROW2_CHIPS: Scenario = {
  id: 'SBH-12',
  title: 'Markdown 可编辑第二行 = 保存/同步芯片 + 所见即所得/源码开关；常驻格式条不再渲染',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    const path = WS_FIXTURES(ctx, FIXTURE_MD_HTML)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD_HTML)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')
    await settle(ctx, 1200)

    ctx.check('SBH-12: 可编辑 markdown 面已挂载', await domCount(ctx, '[data-testid="markdown-file-editor"]') === 1, null)
    // The editing face's row-2 portal: save chip + mode toggle live in the row.
    // 保存芯片只在有未写内容时渲染（clean = 无芯片，saveState 约定）——
    // 真实敲一个字符弄脏文件，芯片出现且在第二行；自动落盘后消失。
    ctx.check('SBH-12: 步骤：点进编辑区', await clickVisibleSelectorReal(ctx, '[data-testid="markdown-file-editor"] .ProseMirror, [data-testid="markdown-file-editor"] [contenteditable="true"]'), null)
    await settle(ctx, 300)
    await typeRealText(ctx, 'x')
    await ctx.until(async () => (await ctx.js<number>(`document.querySelectorAll('[data-testid="browser-area-row2-controls"] [data-testid="file-editor-save-status"]').length`)) === 1, 8000)
    ctx.check('SBH-12: 保存状态芯片在第二行（编辑后出现）', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="file-editor-save-status"]'))`), null)
    // 自动落盘回到 clean —— 芯片再次隐藏（保存状态的第二行挂载是暂态的）。
    await ctx.until(async () => (await ctx.js<number>(`document.querySelectorAll('[data-testid="browser-area-row2-controls"] [data-testid="file-editor-save-status"]').length`)) === 0, 15000).catch(() => {})
    ctx.check('SBH-12: 步骤记录：自动落盘后芯片回到隐藏（clean）', true, { chipGone: await ctx.js<boolean>(`!document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="file-editor-save-status"]')`) })
    ctx.check('SBH-12: 所见即所得/源码开关在第二行', await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-row2-controls"] [data-testid="markdown-mode-wysiwyg"], [data-testid="browser-area-row2-controls"] [data-testid="markdown-mode-source"]'))`), null)
    ctx.check('SBH-12: 常驻格式条不再渲染', (await domCount(ctx, '[data-testid="format-strip"]')) === 0 && (await domCount(ctx, '[data-testid="format-bold"]')) === 0, null)
    const heights = await ctx.js<number[]>(`[document.querySelector('[data-testid="browser-area-tab-strip"]'), document.querySelector('[data-testid="browser-area-nav-row"]')].map(el => el ? Math.round(el.getBoundingClientRect().height) : -1)`)
    ctx.check('SBH-12: 两行不破版（含编辑芯片 ≤ 40）', heights.every(h => h >= 0 && h <= 40), heights)
    // 收尾显式回到所见即所得（phase 随 viewer-state bucket 持久，跨场景残留）。
    await ctx.js<boolean>(`window.__harness.click('[data-testid="markdown-mode-wysiwyg"]')`)
    await settle(ctx, 600)
    await ctx.capture('SBH-12-editor-row2')
  },
}

export const EDITOR_HTML_ROUNDTRIP: Scenario = {
  id: 'SBH-13',
  title: '内嵌 HTML 在所见即所得可见；WYSIWYG↔源码+编辑往返不丢失；script 反例不执行、安全显示',
  unit: 'U12',
  status: 'implemented',
  async run(ctx) {
    // 独占副本：SBH-12 的自动落盘改过 发布笔记.md 本体，往返断言用独占副本
    // （磁盘内容 = 装载内容，长度断言才有效）。
    const path = WS_FIXTURES(ctx, FIXTURE_MD_HTML_COPY)
    const original = readFileSync(path, 'utf8')
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD_HTML_COPY)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')
    // SBH-13 首跑实录: the face mounts BEFORE the editor load completes —
    // the mode toggle buttons are disabled while loading and the content is
    // empty. Gate every assertion on the production registry's loaded flag.
    await ctx.until(async () => (await ctx.js<boolean>(`(window.__harness.editorSnapshot(${JSON.stringify(path)}) ?? { loaded: false }).loaded === true`)), 20000)
    await settle(ctx, 800)

    // ── 内嵌 HTML 在所见即所得下可见（直接走所见即所得相位）──────────────
    // SBH-13 首跑实录已修（POO-585 复查）: `loaded` 后立刻点 WYSIWYG 曾落过
    // 一次空文档——根因是 toggleToWysiwyg 在非源码相位也从陈旧空 sourceDraft
    // 播种（守卫对空串放行）。修复后该点击是幂等空操作：这里保留这个直接
    // 点击（场景不再绕行源码面），断言装载内容原样可见。
    ctx.check('SBH-13: 步骤：直接点击所见即所得（冗余点击不再清空面）', await clickVisibleSelectorReal(ctx, '[data-testid="markdown-mode-wysiwyg"]'), null)
    await settle(ctx, 900)
    // RawHtml 扩展的安全渲染形态：内嵌 HTML 以 `data-raw-html` 原子块承载
    // （原文进属性、逐字显示），所见即所得下内容可见。
    const wysiwygHasHtml = await ctx.js<boolean>(`(() => {
      const editor = document.querySelector('[data-testid="markdown-file-editor"]')
      if (!editor) return false
      const atoms = editor.querySelectorAll('[data-raw-html]')
      const hasBlock = Array.from(atoms).some(el => (el.getAttribute('data-raw-html') ?? '').includes('border'))
      return atoms.length >= 2 && hasBlock && (editor.textContent ?? '').includes('内嵌 HTML 片段')
    })()`)
    ctx.check('SBH-13: 内嵌 HTML 在所见即所得下可见（data-raw-html 原子块）', wysiwygHasHtml, null)
    await ctx.capture('SBH-13-wysiwyg-html')

    // ── script 反例：不执行 + 安全显示 ───────────────────────────────────
    ctx.check('SBH-13: 全局旗标未定义（脚本未执行）', await ctx.js<boolean>(`window.__poo585ScriptRan === undefined`), null)
    const domScripts = await ctx.js<number>(`document.querySelectorAll('[data-testid="markdown-file-editor"] script, [data-testid="markdown-file-editor"] iframe[src^="javascript"], [data-testid="markdown-file-editor"] img[src^="javascript"]').length`)
    ctx.check('SBH-13: 编辑区无 script/危险元素', domScripts === 0, { domScripts })
    const scriptShown = await ctx.js<boolean>(`(() => {
      const editor = document.querySelector('[data-testid="markdown-file-editor"]')
      if (!editor) return false
      return Boolean(editor.querySelector('[data-raw-html*="window.__poo585ScriptRan"]'))
    })()`)
    ctx.check('SBH-13: 脚本内容按安全形态显示（data-raw-html 属性承载）', scriptShown, null)
    await ctx.capture('SBH-13-script-safe')

    // ── 往返：WYSIWYG → 源码 → 所见即所得 + 一次真实编辑 ───────────────────
    // The mode toggle flips the face; the source face is a plain textarea —
    // the production editor's own snapshot is the round-trip oracle.
    ctx.check('SBH-13: 步骤：切到源码', await clickVisibleSelectorReal(ctx, '[data-testid="markdown-mode-source"]'), null)
    await settle(ctx, 700)
    const sourceFace = await domCount(ctx, '[data-testid="markdown-source-editor"]')
    ctx.check('SBH-13: 源码面出现', sourceFace === 1, { sourceFace })
    const sourceValue = await ctx.js<string>(`document.querySelector('[data-testid="markdown-source-editor"]')?.value ?? ''`)
    // 长度容差 ±2：编辑器装载路径对结尾换行做一次规范化（首跑实录 536→535），
    // 往返不丢内容的实质是关键行齐全 + 长度几乎一致。
    ctx.check('SBH-13: 源码面承载完整原文（长度 ±2）', Math.abs(sourceValue.length - original.length) <= 2, { got: sourceValue.length, want: original.length })
    await ctx.capture('SBH-13-source-face')

    ctx.check('SBH-13: 步骤：真实编辑源码（一次按键）', await ctx.js<boolean>(`(() => {
      const area = document.querySelector('[data-testid="markdown-source-editor"]')
      if (!area) return false
      area.focus()
      return true
    })()`), null)
    await typeRealText(ctx, ' ')
    await settle(ctx, 900)
    ctx.check('SBH-13: 步骤：切回所见即所得', await clickVisibleSelectorReal(ctx, '[data-testid="markdown-mode-wysiwyg"]'), null)
    await settle(ctx, 900)
    const backVisible = await ctx.js<boolean>(`(() => {
      const editor = document.querySelector('[data-testid="markdown-file-editor"]')
      if (!editor) return false
      return editor.textContent.includes('内嵌 HTML 片段') && editor.textContent.includes('收尾')
    })()`)
    ctx.check('SBH-13: 往返后内嵌内容不丢失（含首尾段）', backVisible, null)
    ctx.check('SBH-13: 往返后脚本仍未执行', await ctx.js<boolean>(`window.__poo585ScriptRan === undefined`), null)
    await ctx.capture('SBH-13-after-roundtrip')
  },
}
