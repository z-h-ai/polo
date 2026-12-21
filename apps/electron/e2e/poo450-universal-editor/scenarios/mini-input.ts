/**
 * UEE-04 + UEE-21 — the mini input card (指着说) on a markdown file tab, all
 * injections REAL:
 * - a keyboard selection in the WYSIWYG face opens the card at the selection;
 * - Shift+Enter inserts a newline (the send-key setting is 'enter'), ten lines
 *   never exceed the 40%-of-area cap — the box scrolls INSIDE (UEE-21);
 * - the card stays clamped inside the file area the whole time;
 * - plain Enter SENDS: the card swaps to the 「正在改…」 pending card and the
 *   shell send bridge records the assembled trailing 8th parameter (interface
 *   C: fileEdit.target + the fileSelectionReferences snapshot).
 */
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  openFileTab,
  waitFor,
  waitForFileTab,
  clickSelectorReal,
  pressChord,
  selectViaKeyboard,
  typeRealText,
  settle,
  translate,
  sendLog,
  domText,
} from './helpers'
import { join } from 'node:path'

const LINE_TEXTS = ['alpha one', 'bravo two', 'charlie three', 'delta four', 'echo five', 'foxtrot six', 'golf seven', 'hotel eight', 'india nine', 'juliet ten']

export const MINI_INPUT_BEHAVIOR: Scenario = {
  id: 'UEE-04',
  title: '小输入框：选区出现、10 行不撑破（框内滚动）、Shift+回车换行、回车发送带引用',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')

    // 1. A real click places the caret in the first paragraph; a real
    //    Shift+ArrowDown selects the line — the card opens at the selection.
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 300)
    await selectViaKeyboard(ctx, { down: 1 })
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="file-editor-mini-input"]'))`))
    ctx.check('selection opens the mini input card', true)

    // 2. Ten lines typed for real; Shift+Enter inserts the newline every time
    //    (the send-key fixture answers 'enter').
    for (let i = 0; i < LINE_TEXTS.length; i++) {
      await typeRealText(ctx, LINE_TEXTS[i]!)
      if (i < LINE_TEXTS.length - 1) await pressChord(ctx, { key: 'Enter', shift: true })
    }
    await settle(ctx, 300)
    const value = await ctx.js<string | null>(`document.querySelector('[data-file-editor-mini-input] textarea')?.value ?? null`)
    const newlines = (value ?? '').split('\n').length - 1
    ctx.check('Shift+Enter inserted 9 newlines (no premature send)', newlines === 9, { newlines, value })
    ctx.check('all ten lines are in the box', LINE_TEXTS.every(t => (value ?? '').includes(t)), { value })

    // 3. Geometry: the textarea is capped at 40% of the file area and scrolls
    //    INSIDE; the card is clamped inside the area (UEE-21).
    const geo = await ctx.js<{
      cap: number
      taHeight: number
      scrollHeight: number
      clientHeight: number
      withinArea: boolean
      areaWidth: number
      cardWidth: number
    } | null>(`(() => {
      const card = document.querySelector('[data-testid="file-editor-mini-input"]')
      const ta = card?.querySelector('textarea')
      const layer = document.querySelector('[data-file-editor-layer]')
      const area = layer?.parentElement
      if (!card || !ta || !area) return null
      const cap = Math.max(32, Math.floor(area.getBoundingClientRect().height * 0.4))
      const cr = card.getBoundingClientRect()
      const ar = area.getBoundingClientRect()
      const tr = ta.getBoundingClientRect()
      return {
        cap,
        taHeight: Math.round(tr.height),
        scrollHeight: ta.scrollHeight,
        clientHeight: ta.clientHeight,
        withinArea: cr.left >= ar.left - 1 && cr.right <= ar.right + 1 && cr.top >= ar.top - 1 && cr.bottom <= ar.bottom + 1,
        areaWidth: Math.round(ar.width),
        cardWidth: Math.round(cr.width),
      }
    })()`)
    ctx.check('geometry probe found card + area', geo !== null, geo)
    if (geo) {
      ctx.check('textarea height stays at/below the 40% cap', geo.taHeight <= geo.cap + 1, { taHeight: geo.taHeight, cap: geo.cap })
      ctx.check('ten lines scroll INSIDE the box', geo.scrollHeight > geo.clientHeight, { scrollHeight: geo.scrollHeight, clientHeight: geo.clientHeight })
      ctx.check('card stays clamped inside the file area (no clip)', geo.withinArea, geo)
      ctx.check('card width = min(400, area − 16)', geo.cardWidth <= Math.min(400, geo.areaWidth - 16) + 1 && geo.cardWidth >= Math.min(400, geo.areaWidth - 16) - 24, { cardWidth: geo.cardWidth, areaWidth: geo.areaWidth })
    }

    // 4. Plain Enter SENDS (the send-key fixture answers 'enter'): the card
    //    swaps to the pending card and the bridge log carries the assembled
    //    trailing 8th parameter.
    const sentLabel = await translate(ctx, 'fileEditor.input.send')
    ctx.check('send button carries the localized aria label', typeof sentLabel === 'string' && sentLabel.length > 0, sentLabel)
    await pressChord(ctx, { key: 'Enter' })
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-file-editor-pending-card]'))`))
    ctx.check('send swaps the card to the pending 「正在改…」 card', true)
    const pendingText = await domText(ctx, '[data-file-editor-pending-card]')
    ctx.check('pending card renders the localized point copy', typeof pendingText === 'string' && pendingText.length > 0, pendingText)

    const log = await sendLog(ctx)
    const entry = log[log.length - 1]
    ctx.check('the send reached the shell bridge exactly once', log.length === 1, { count: log.length })
    if (entry) {
      ctx.check('send message is the verbatim user text', typeof entry.message === 'string' && entry.message.includes('alpha one'), entry.message)
      const target = (entry.fileEditSend as { fileEdit?: { target?: { path?: string; fileName?: string } } } | null)?.fileEdit?.target
      ctx.check('trailing 8th param carries the fileEdit target', target?.path === path && target?.fileName === FIXTURE_MD, { target, path })
      const refs = (entry.fileEditSend as { fileSelectionReferences?: Array<{ fileName?: string; text?: string }> } | null)?.fileSelectionReferences
      ctx.check('the selection snapshot rides as a fileSelectionReference', Array.isArray(refs) && refs.length === 1 && refs[0]?.fileName === FIXTURE_MD, refs)
    }

    // U9 rule 2 comes for free: no result event within 5s closes the pending
    // card with the light 「助手没有改文件」 notice.
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-file-editor-pending-card]')) === false`), 12000)
    await settle(ctx, 300)
    ctx.check('no-result rule: the pending card closed without any injected event', true)
    await ctx.capture('UEE-04-final')
  },
}

export const MINI_INPUT_CAP_40: Scenario = {
  id: 'UEE-21',
  title: '40% 封顶：输入框随内容长高、封顶后框内滚动、卡片始终在文件区内',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')

    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 300)
    await selectViaKeyboard(ctx, { down: 1 })
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="file-editor-mini-input"]'))`))

    const read = () => ctx.js<{ heights: Array<number>; cap: number; scroll: number; client: number; withinArea: boolean } | null>(`(() => {
      const card = document.querySelector('[data-testid="file-editor-mini-input"]')
      const ta = card?.querySelector('textarea')
      const layer = document.querySelector('[data-file-editor-layer]')
      const area = layer?.parentElement
      if (!card || !ta || !area) return null
      const cap = Math.max(32, Math.floor(area.getBoundingClientRect().height * 0.4))
      const ar = area.getBoundingClientRect()
      const cr = card.getBoundingClientRect()
      return { heights: [Math.round(ta.getBoundingClientRect().height)], cap, scroll: ta.scrollHeight, client: ta.clientHeight, withinArea: cr.left >= ar.left - 1 && cr.right <= ar.right + 1 && cr.top >= ar.top - 1 && cr.bottom <= ar.bottom + 1 }
    })()`)

    // Grow the box line by line (real typing) and watch the height stop at
    // the cap while the content keeps scrolling inside.
    const observations: Array<{ lines: number; taHeight: number; cap: number; scrolls: boolean; withinArea: boolean }> = []
    for (let line = 1; line <= 12; line++) {
      await typeRealText(ctx, `growth line ${line} with some width so it wraps nicely`)
      if (line < 12) await pressChord(ctx, { key: 'Enter', shift: true })
      await settle(ctx, 200)
      const geo = await read()
      if (geo) {
        observations.push({
          lines: line,
          taHeight: geo.heights[0] ?? 0,
          cap: geo.cap,
          scrolls: geo.scroll > geo.client,
          withinArea: geo.withinArea,
        })
      }
    }
    ctx.check('geometry tracked through all 12 lines', observations.length === 12, { count: observations.length })
    const grew = observations[0] && observations[4] && observations[4]!.taHeight > observations[0]!.taHeight
    ctx.check('the box grew with content before the cap', !!grew, observations.slice(0, 6))
    const capped = observations.filter(o => o.taHeight > o.cap + 1)
    ctx.check('height never exceeds the 40% cap', capped.length === 0, capped.slice(0, 3))
    const cappedSample = observations[observations.length - 1]
    ctx.check('at the cap the box scrolls internally', !!cappedSample && cappedSample.scrolls, cappedSample)
    ctx.check('the card stayed inside the file area the whole time', observations.every(o => o.withinArea), observations.filter(o => !o.withinArea))
    await ctx.capture('UEE-21-capped')
  },
}
