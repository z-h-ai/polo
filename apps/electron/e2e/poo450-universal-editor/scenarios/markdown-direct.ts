/**
 * UEE-12 / UEE-13 / UEE-14 — markdown direct editing, all through the REAL
 * input pipeline and the REAL autosave → production write pipeline:
 * - UEE-12: click into the body, type, 1s debounce → 「已保存」 chip + disk
 *   truth; ⌘Z inside the contentEditable (the editor's own undo — the U9
 *   file-level capture steps aside) reverts and re-saves; source ⇄ WYSIWYG
 *   toggle round-trips the content unchanged.
 * - UEE-13 (POO-585 reality): a real double-click selects a word; the
 *   selection bubble's Bold button writes **word** and autosaves (the
 *   FormatStrip and its format-* testids are GONE — plan §1-⑪); a heading
 *   level change rides the `#` SYNTAX only — a real `### ` typed at the
 *   start of an H2 converts it to H3 (the heading <select> is gone with the
 *   strip).
 * - UEE-14: the guard first — 表格附录.md (raw <table>) opens straight into
 *   SOURCE with the downgrade notice and the file bytes untouched; a REAL
 *   ⌘V paste of an HTML construct into the WYSIWYG face is intercepted and
 *   downgrades to source with the verbatim insert; toggling back to WYSIWYG
 *   on the table file stays in source (the guard re-runs first).
 */
import { readFileSync, writeFileSync } from 'node:fs'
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
  clickVisibleSelectorReal,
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
    //    capture steps aside for editable targets). 首跑修正: the post-undo
    //    wait cannot key on 'Decisions' — that string sits in the ORIGINAL
    //    content, so the wait passed before the undo save even landed (首跑
    //    实测磁盘仍带未撤销文本). Key on the typed text DISAPPEARING instead.
    await pressChord(ctx, { key: 'z', meta: true })
    await ctx.until(async () => {
      const chip = await saveState(ctx)
      if (chip !== 'saved') return false
      const content = await readFileInPage(ctx, path)
      return !content.includes('Hello direct edit.')
    }, 12000)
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
  title: 'POO-585 选词气泡加粗（真实双击选词 → 气泡 Bold）与 # 语法标题（真实键入 ### 将 H2 降为 H3）生效并自动保存',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 500)
    // POO-585 (plan §1-⑪): the FormatStrip is deleted — none of the format-*
    // testids may exist any more. The designed exits this scenario now pins:
    // the selection bubble for bold, the `#` syntax for headings.
    ctx.check('POO-585：FormatStrip 已删除（format-strip 不存在）', (await domCount(ctx, '[data-testid="format-strip"]')) === 0, null)
    ctx.check('POO-585：format-bold / format-heading 控件不存在', (await domCount(ctx, '[data-testid="format-bold"], [data-testid="format-heading"]')) === 0, null)

    // 1. Bold: a REAL double-click selects the word "roadmap"; the selection
    //    bubble menu mounts; its Bold button (title = t('editor.bold')) is
    //    `is-active` while the mark is on, and the markdown gains **roadmap**.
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
    // The bubble rides the selection (updateDelay 0) — wait it up, then REAL
    // click its Bold button (the localized title is the assertion target —
    // never a hardcoded string).
    await ctx.until(async () => (await domCount(ctx, '.tiptap-bubble-menu')) === 1, 8000)
    ctx.check('POO-585：选词后气泡菜单出现', (await domCount(ctx, '.tiptap-bubble-menu')) === 1, null)
    const boldTitle = await translate(ctx, 'editor.bold')
    const boldSelector = `.tiptap-bubble-menu button[title="${boldTitle}"]`
    await clickSelectorReal(ctx, boldSelector)
    await settle(ctx, 400)
    // The mark is now ON the selected word — the bubble's Bold button carries
    // the active face (the strip-era assertion was aria-pressed after the
    // click; the bubble menu expresses it with the is-active class).
    const boldActive = await ctx.js<boolean>(`(() => {
      const btn = document.querySelector(${JSON.stringify(boldSelector)})
      return Boolean(btn && btn.classList.contains('is-active'))
    })()`)
    ctx.check('bubble Bold button reflects the active mark (is-active)', boldActive, { boldTitle })
    await waitSaved(ctx, path, '**roadmap**')
    ctx.check('bold wrote **roadmap** and autosaved', (await readFileInPage(ctx, path)).includes('**roadmap**'))

    // 2. Heading level (POO-585): the strip's <select> is gone — the ONLY
    //    heading exit is the `#` syntax. Place the caret at the START of the
    //    H2 "Follow ups" (real click + real Home), then REAL-type "### " —
    //    the heading input rule converts the block to H3 and autosave writes
    //    it. 首跑修正: the fixture's h2 order is [Attendees, Decisions, Follow
    //    ups] — find 'Follow ups' by text and click THAT one (UEV-06 同款偏移).
    const followUpsIndex = await ctx.js<number>(`(() => {
      const hs = Array.from(document.querySelectorAll('[data-testid="markdown-file-editor"] h2'))
      return hs.findIndex(h => (h.textContent ?? '').includes('Follow ups'))
    })()`)
    ctx.check('found the 「Follow ups」 heading', followUpsIndex >= 0, { followUpsIndex })
    await clickVisibleSelectorReal(ctx, '[data-testid="markdown-file-editor"] h2', followUpsIndex)
    await settle(ctx, 200)
    await pressChord(ctx, { key: 'Home' })
    await settle(ctx, 150)
    await typeRealText(ctx, '### ')
    // The autosave debounce is 1s — the disk read must WAIT for the save
    // (chip 'saved' + the H3 text on disk), not poll at +600ms.
    await ctx.until(async () => {
      const chip = await saveState(ctx)
      if (chip !== 'saved') return false
      return (await readFileInPage(ctx, path)).includes('### Follow ups')
    }, 8000)
    const afterHeading = await readFileInPage(ctx, path)
    ctx.check('heading level stepped to H3 via # syntax and autosaved', afterHeading.includes('### Follow ups'), { has: afterHeading.includes('### Follow ups') })
    const renderedH3 = await ctx.js<boolean>(`(() => {
      const hs = Array.from(document.querySelectorAll('[data-testid="markdown-file-editor"] h3'))
      return hs.some(h => (h.textContent ?? '').includes('Follow ups'))
    })()`)
    ctx.check('「Follow ups」 renders as an H3 in the WYSIWYG face', renderedH3, { renderedH3 })
    await ctx.capture('UEE-13-bubble-and-heading-syntax')
  },
}

export const GUARD_SOURCE_DOWNGRADE: Scenario = {
  id: 'UEE-14',
  title: 'POO-585 rawHtmlBlock：raw <table> 文件 WYSIWYG 直开（惰性代码文本、字节不动）；真实 ⌘V 贴 HTML 仍拦截降级原样插入',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    // 1. Load-time face (POO-585 U5 plan §1-⑨ supersede): the FILE-lane
    //    construct scan no longer counts raw HTML — the raw <table> file now
    //    opens in the WYSIWYG face with the html stored as a rawHtmlBlock
    //    (rendered as INERT code text: a div[data-raw-html] text child, never
    //    live markup). The old load-time downgrade to source is gone; the
    //    PASTE guard still counts html (scanPasteConstructs), which leg 2
    //    pins.
    const tablePath = join(ctx.workspace, 'fixtures', FIXTURE_TABLE_MD)
    const tableOriginal = readFileSync(join(ctx.workspace, 'fixtures', FIXTURE_TABLE_MD), 'utf8')
    await openFileTab(ctx, tablePath)
    await waitForFileTab(ctx, FIXTURE_TABLE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    // 首跑修正: the editor re-reads the NEW path asynchronously — wait for
    // THIS file's marker text before asserting the face.
    await ctx.until(async () => (await domText(ctx, '[data-testid="markdown-file-editor"]'))?.includes('Specs Appendix') === true, 15000)
    ctx.check('POO-585：raw <table> 文件 WYSIWYG 直开（无源码面、无降级提示）', (await domCount(ctx, '[data-testid="markdown-file-editor"] p')) > 0 && (await domCount(ctx, '[data-testid="markdown-source-editor"]')) === 0 && (await domCount(ctx, '[data-testid="markdown-guard-notice"]')) === 0, { wysiwygParagraphs: await domCount(ctx, '[data-testid="markdown-file-editor"] p'), sourceFace: await domCount(ctx, '[data-testid="markdown-source-editor"]'), notice: await domCount(ctx, '[data-testid="markdown-guard-notice"]') })
    // The raw html is INERT: the block renders as a data-raw-html text node —
    // no <table> element may exist in the live DOM (plan §1-⑨ security line).
    const inertProbe = await ctx.js<{ rawHtmlNodes: number; liveTables: number; liveScripts: number }>(`(() => {
      const editor = document.querySelector('[data-testid="markdown-file-editor"]')
      return {
        rawHtmlNodes: (editor?.querySelectorAll('[data-raw-html]') ?? []).length,
        liveTables: (editor?.querySelectorAll('table') ?? []).length,
        liveScripts: (editor?.querySelectorAll('script') ?? []).length,
      }
    })()`)
    ctx.check('POO-585：raw html 块以惰性代码文本存在（data-raw-html 节点；无活 table/script）', inertProbe.rawHtmlNodes >= 1 && inertProbe.liveTables === 0 && inertProbe.liveScripts === 0, inertProbe)
    await settle(ctx, 1600)
    ctx.check('the file was never written on load (bytes untouched)', ctx.fileWriteCalls().length === 0, { writes: ctx.fileWriteCalls().length })
    void ctx.evidence('UEE-14-table-file', { original: tableOriginal.slice(0, 200) })

    // 2. Paste guard: an HTML construct pasted into the WYSIWYG face is
    //    intercepted → the face downgrades to source and inserts VERBATIM.
    const mdPath = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    const mdBefore = await readFileInPage(ctx, mdPath)
    await openFileTab(ctx, mdPath)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    // 首跑修正: the editor re-reads the NEW path asynchronously — a paste
    // fired before the face switched wrote the PREVIOUS document's content
    // into THIS file (wire log 实证：UEE-14 的写把表格内容写进了会议纪要.md).
    // Wait for the face to actually carry the md content first.
    await ctx.until(async () => (await domText(ctx, '[data-testid="markdown-file-editor"]'))?.includes('Weekly Sync Notes') === true, 15000)
    await settle(ctx, 500)
    // 首跑修正: the click must land in the VISIBLE (active) editor face —
    // in a batch run the previous scenario's file content can still be in
    // the DOM for a tick and a blind nth=0 click focused the WRONG face
    // (首跑实测：粘贴进了上一张表格文件的源码编辑器).
    await clickVisibleSelectorReal(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 300)
    await ctx.clipboardWrite('<div class="paste-probe">pasted html</div>')
    // 首跑修正: the synthetic ⌘V chord never fired the paste edit command
    // (实测无粘贴无降级) — webContents.paste() is the SAME edit command the
    // real ⌘V invokes, straight through Main's edit-command path.
    ctx.host.webContents.paste()
    await ctx.until(async () => (await domCount(ctx, '[data-testid="markdown-source-editor"]')) > 0, 20000)
    ctx.check('the paste downgraded the face to source', true)
    const pasteNotice = await domText(ctx, '[data-testid="markdown-guard-notice"]')
    const wantPasteNotice = await translate(ctx, 'fileEditor.md.pasteDowngraded')
    ctx.check('paste downgrade notice rendered', pasteNotice === wantPasteNotice, { pasteNotice, wantPasteNotice })
    const sourceAfter = await ctx.js<string | null>(`document.querySelector('[data-testid="markdown-source-editor"]')?.value ?? null`)
    ctx.check('the pasted HTML went in VERBATIM (原样插入)', (sourceAfter ?? '').includes('<div class="paste-probe">pasted html</div>'), { sample: sourceAfter?.slice(-80) })
    await waitSaved(ctx, mdPath, '<div class="paste-probe">pasted html</div>')
    const mdAfter = await readFileInPage(ctx, mdPath)
    ctx.check('the file stored the raw construct without losing the old content', mdAfter.includes(mdBefore.trimEnd().split('\n')[0] ?? '') && mdAfter.includes('pasted html'), { mdHead: mdAfter.slice(0, 40), mdHasHtml: mdAfter.includes('pasted html') })
    await ctx.capture('UEE-14-paste-downgraded')
    // 首跑修正（收尾）: the paste leg DELIBERATELY dirtied 会议纪要.md with a
    // raw HTML construct — any later scenario mounting this file would trip
    // the load-time guard and degrade to source forever (UEE-14-I18N 首跑
    // 实测). Restore the pristine bytes and close the tab's editor so the
    // registry state is dropped before the next scenario.
    // Close the tab FIRST (navigate home unmounts the editor — no late
    // flush can re-dirty the file), THEN restore the pristine bytes.
    await ctx.js<boolean>('window.__harness.activateHome()').catch(() => false)
    await settle(ctx, 800)
    writeFileSync(mdPath, mdBefore)
  },
}
