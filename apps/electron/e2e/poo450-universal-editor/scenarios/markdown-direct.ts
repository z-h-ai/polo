/**
 * UEE-12 / UEE-13 / UEE-14 — markdown direct editing, all through the REAL
 * input pipeline and the REAL autosave → production write pipeline:
 * - UEE-12: click into the body, type, 1s debounce → 「已保存」 chip + disk
 *   truth; ⌘Z inside the contentEditable (the editor's own undo — the U9
 *   file-level capture steps aside) reverts and re-saves; source ⇄ WYSIWYG
 *   toggle round-trips the content unchanged.
 * - UEE-13: a real double-click selects a word; the format strip's bold
 *   toggle writes **word** and autosaves; the heading <select> stepped via
 *   REAL keyboard (Esc closes the native popup, ArrowDown changes the level)
 *   writes the deeper heading level.
 * - UEE-14: the guard first — 表格附录.md (raw <table>) opens straight into
 *   SOURCE with the downgrade notice and the file bytes untouched; a REAL
 *   ⌘V paste of an HTML construct into the WYSIWYG face is intercepted and
 *   downgrades to source with the verbatim insert; toggling back to WYSIWYG
 *   on the table file stays in source (the guard re-runs first).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  FIXTURE_TABLE_MD,
  openFileTab,
  waitFor,
  waitForFileTab,
  clickSelectorReal,
  doubleClickSelectorReal,
  pressChord,
  typeRealText,
  settle,
  saveState,
  domCount,
  domText,
  translate,
} from './helpers'

const readFileInPage = (ctx: Parameters<Scenario['run']>[0], path: string) =>
  ctx.host.webContents.executeJavaScript(`window.electronAPI.readFile(${JSON.stringify(path)}).then(r => String(r)).catch(e => 'READ-FAILED:' + String(e))`) as Promise<string>

async function waitSaved(ctx: Parameters<Scenario['run']>[0], path: string, wantIncludes: string, ms = 12000): Promise<void> {
  await ctx.until(async () => {
    const chip = await saveState(ctx)
    if (chip !== 'saved') return false
    const content = await readFileInPage(ctx, path)
    return content.includes(wantIncludes)
  }, ms)
}

export const MARKDOWN_DIRECT_EDIT: Scenario = {
  id: 'UEE-12',
  title: 'Markdown 直接改：点进正文→改→1s 已保存→⌘Z→切源码往返一致',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 500)

    // Idle file never writes back (基线 = ser(parse(src)), 未编辑不写回).
    const writesBefore = ctx.fileWriteCalls().length
    await settle(ctx, 1600)
    ctx.check('an opened-but-unedited file never writes back', ctx.fileWriteCalls().length === writesBefore, { writes: ctx.fileWriteCalls().length })

    // 1. Click into the first paragraph, type for real, wait the 1s debounce.
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 300)
    await typeRealText(ctx, 'Hello direct edit. ')
    const savingSoon = await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="markdown-file-editor"]'))`)
    ctx.check('editor face still mounted while typing', savingSoon)
    await waitSaved(ctx, path, 'Hello direct edit.')
    ctx.check('1s debounce wrote the change and flashed 「已保存」', true)
    ctx.check('disk carries the typed text', (await readFileInPage(ctx, path)).includes('Hello direct edit.'))

    // 2. ⌘Z INSIDE the contentEditable — the editor's own undo (the U9
    //    capture steps aside for editable targets).
    await pressChord(ctx, { key: 'z', meta: true })
    await settle(ctx, 400)
    await waitSaved(ctx, path, 'decisions')
    const afterUndo = await readFileInPage(ctx, path)
    ctx.check('⌘Z removed the typed text', !afterUndo.includes('Hello direct edit.'), { sample: afterUndo.slice(0, 80) })
    ctx.check('the undo itself was written back (autosave after revert)', afterUndo.length > 0)

    // 3. Source round trip: the source face opens on the editor truth.
    await clickSelectorReal(ctx, '[data-testid="markdown-mode-source"]')
    await ctx.until(async () => (await domCount(ctx, '[data-testid="markdown-source-editor"]')) > 0)
    const sourceValue = await ctx.js<string | null>(`document.querySelector('[data-testid="markdown-source-editor"]')?.value ?? null`)
    ctx.check('source face opens on the current content', typeof sourceValue === 'string' && sourceValue.includes('Decisions'), { sample: sourceValue?.slice(0, 60) })
    // Edit in source; the same pipeline saves it.
    await clickSelectorReal(ctx, '[data-testid="markdown-source-editor"]')
    await typeRealText(ctx, 'Source lane note.')
    await waitSaved(ctx, path, 'Source lane note.')
    ctx.check('source edits save through the same pipeline', (await readFileInPage(ctx, path)).includes('Source lane note.'))
    // Back to WYSIWYG: the guard runs first, then the face seeds.
    await clickSelectorReal(ctx, '[data-testid="markdown-mode-wysiwyg"]')
    await ctx.until(async () => (await domCount(ctx, '[data-testid="markdown-file-editor"] p')) > 0)
    const wysiwygText = await domText(ctx, '[data-testid="markdown-file-editor"]')
    ctx.check('WYSIWYG round-trips the source content unchanged', (wysiwygText ?? '').includes('Source lane note.') && (wysiwygText ?? '').includes('Decisions'), { sample: wysiwygText?.slice(0, 100) })
    await ctx.capture('UEE-12-roundtrip')
  },
}

export const FORMAT_STRIP: Scenario = {
  id: 'UEE-13',
  title: '格式条：加粗（真实双击选词）与标题级别（真实键盘步进 select）生效并自动保存',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')
    await waitFor(ctx, '[data-testid="format-strip"]')
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 500)

    // 1. Bold: a REAL double-click selects the word "roadmap"; the strip's
    //    bold button goes aria-pressed and the markdown gains **roadmap**.
    const wordTarget = await ctx.js<{ x: number; y: number } | null>(`(() => {
      const nodes = Array.from(document.querySelectorAll('[data-testid="markdown-file-editor"] p'))
      const p = nodes.find(n => (n.textContent ?? '').includes('roadmap'))
      if (!p) return null
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT)
      let node = walker.nextNode()
      while (node) {
        const idx = (node.textContent ?? '').indexOf('roadmap')
        if (idx >= 0) {
          const range = document.createRange()
          range.setStart(node, idx)
          range.setEnd(node, idx + 'roadmap'.length)
          const r = range.getBoundingClientRect()
          if (r.width > 0) return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
        }
        node = walker.nextNode()
      }
      return null
    })()`)
    ctx.check('found the target word in the rendered paragraph', wordTarget !== null, wordTarget)
    if (!wordTarget) return
    // Double-click via two real clicks with clickCount=2 (native word select).
    const wc = ctx.host.webContents
    wc.sendInputEvent({ type: 'mouseDown', x: wordTarget.x, y: wordTarget.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
    wc.sendInputEvent({ type: 'mouseUp', x: wordTarget.x, y: wordTarget.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
    await settle(ctx, 60)
    wc.sendInputEvent({ type: 'mouseDown', x: wordTarget.x, y: wordTarget.y, button: 0, clickCount: 2 } as unknown as Electron.MouseInputEvent)
    wc.sendInputEvent({ type: 'mouseUp', x: wordTarget.x, y: wordTarget.y, button: 0, clickCount: 2 } as unknown as Electron.MouseInputEvent)
    await settle(ctx, 400)
    await clickSelectorReal(ctx, '[data-testid="format-bold"]')
    await settle(ctx, 400)
    const boldPressed = await ctx.js<boolean>(`document.querySelector('[data-testid="format-bold"]')?.getAttribute('aria-pressed') === 'true'`)
    ctx.check('bold button reflects the active mark', boldPressed)
    await waitSaved(ctx, path, '**roadmap**')
    ctx.check('bold wrote **roadmap** and autosaved', (await readFileInPage(ctx, path)).includes('**roadmap**'))

    // 2. Heading level: place the caret in the H2 "Follow ups", then step the
    //    <select> with REAL keyboard (Esc closes the native popup first).
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] h2', 1)
    await settle(ctx, 200)
    await clickSelectorReal(ctx, '[data-testid="format-heading"]')
    await settle(ctx, 300)
    await pressChord(ctx, { key: 'Escape' })
    await settle(ctx, 200)
    await pressChord(ctx, { key: 'ArrowDown' })
    await settle(ctx, 500)
    let afterHeading = await readFileInPage(ctx, path)
    if (!afterHeading.includes('### Follow ups')) {
      // Record and retry once more (a second Down = H3→H2 no-op guard: the
      // first Down may have been consumed by the popup dismissal).
      await pressChord(ctx, { key: 'ArrowDown' })
      await settle(ctx, 600)
      afterHeading = await readFileInPage(ctx, path)
    }
    ctx.check('heading level stepped to H3 and autosaved', afterHeading.includes('### Follow ups'), { has: afterHeading.includes('### Follow ups') })
    const selectValue = await ctx.js<string | null>(`document.querySelector('[data-testid="format-heading"]')?.value ?? null`)
    ctx.check('strip reflects the active heading level (3)', selectValue === '3', { selectValue })
    await ctx.capture('UEE-13-format-strip')
  },
}

export const GUARD_SOURCE_DOWNGRADE: Scenario = {
  id: 'UEE-14',
  title: '存不回去自动切源码：表格文件加载即降级；真实 ⌘V 贴 HTML 拦截降级原样插入；回切仍源码',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    // 1. Load-time guard: the raw <table> file opens straight into SOURCE.
    const tablePath = join(ctx.workspace, 'fixtures', FIXTURE_TABLE_MD)
    const tableOriginal = readFileSync(join(ctx.workspace, 'fixtures', FIXTURE_TABLE_MD), 'utf8')
    await openFileTab(ctx, tablePath)
    await waitForFileTab(ctx, FIXTURE_TABLE_MD)
    await waitFor(ctx, '[data-testid="markdown-source-editor"]')
    const notice = await domText(ctx, '[data-testid="markdown-guard-notice"]')
    const wantNotice = await translate(ctx, 'fileEditor.md.guardDowngraded')
    ctx.check('guard downgrade notice rendered on load', notice === wantNotice, { notice, wantNotice })
    ctx.check('no WYSIWYG face for the unstorage file (source face mounted)', (await domCount(ctx, '[data-testid="markdown-source-editor"]')) > 0 && (await domCount(ctx, '[data-testid="markdown-file-editor"] p')) === 0, { sourceFace: await domCount(ctx, '[data-testid="markdown-source-editor"]'), paragraphs: await domCount(ctx, '[data-testid="markdown-file-editor"] p') })
    await settle(ctx, 1600)
    ctx.check('the downgraded file was never written (bytes untouched)', ctx.fileWriteCalls().length === 0, { writes: ctx.fileWriteCalls().length })
    // Toggle back to WYSIWYG re-runs the guard first and stays in source.
    const wysiwygButton = await domCount(ctx, '[data-testid="markdown-mode-wysiwyg"]')
    if (wysiwygButton > 0) {
      await clickSelectorReal(ctx, '[data-testid="markdown-mode-wysiwyg"]')
      await settle(ctx, 600)
      ctx.check('toggle to WYSIWYG re-guards and stays in source', (await domCount(ctx, '[data-testid="markdown-source-editor"]')) > 0 && (await domCount(ctx, '[data-testid="markdown-file-editor"] p')) === 0, {})
      ctx.check('toggle left the bytes untouched', (await readFileInPage(ctx, tablePath)) === tableOriginal)
    }
    void ctx.evidence('UEE-14-table-file', { original: tableOriginal.slice(0, 200) })

    // 2. Paste guard: an HTML construct pasted into the WYSIWYG face is
    //    intercepted → the face downgrades to source and inserts VERBATIM.
    const mdPath = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    const mdBefore = await readFileInPage(ctx, mdPath)
    await openFileTab(ctx, mdPath)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 500)
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 200)
    await ctx.clipboardWrite('<div class="paste-probe">pasted html</div>')
    await pressChord(ctx, { key: 'v', meta: true })
    await ctx.until(async () => (await domCount(ctx, '[data-testid="markdown-source-editor"]')) > 0)
    ctx.check('the paste downgraded the face to source', true)
    const pasteNotice = await domText(ctx, '[data-testid="markdown-guard-notice"]')
    const wantPasteNotice = await translate(ctx, 'fileEditor.md.pasteDowngraded')
    ctx.check('paste downgrade notice rendered', pasteNotice === wantPasteNotice, { pasteNotice, wantPasteNotice })
    const sourceAfter = await ctx.js<string | null>(`document.querySelector('[data-testid="markdown-source-editor"]')?.value ?? null`)
    ctx.check('the pasted HTML went in VERBATIM (原样插入)', (sourceAfter ?? '').includes('<div class="paste-probe">pasted html</div>'), { sample: sourceAfter?.slice(-80) })
    await waitSaved(ctx, mdPath, '<div class="paste-probe">pasted html</div>')
    const mdAfter = await readFileInPage(ctx, mdPath)
    ctx.check('the file stored the raw construct without losing the old content', mdAfter.includes(mdBefore.trimEnd().split('\n')[0] ?? '') && mdAfter.includes('pasted html'), {})
    await ctx.capture('UEE-14-paste-downgraded')
  },
}
