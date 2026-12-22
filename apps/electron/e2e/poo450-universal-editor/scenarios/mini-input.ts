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
  focusMiniInputTextarea,
  typeShiftEnter,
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
    // 首跑修正: the textarea's autoFocus does not take the focus in this
    // environment (实测 activeElement stays BODY) — a char event fired while
    // the DOCUMENT selection is still live lands IN the contenteditable,
    // replaces the selection (the card's anchor) and closes the card before a
    // single line lands. Do what a user does: a real click into the textarea,
    // then verify the focus before typing.
    await focusMiniInputTextarea(ctx)
    ctx.check('a real click focuses the mini-input textarea', await ctx.js<boolean>(`document.activeElement === document.querySelector('[data-file-editor-mini-input] textarea')`))

    // 2. Ten lines typed for real; Shift+Enter inserts the newline every time
    //    (the send-key fixture answers 'enter').
    for (let i = 0; i < LINE_TEXTS.length; i++) {
      await typeRealText(ctx, LINE_TEXTS[i]!)
      if (i < LINE_TEXTS.length - 1) await typeShiftEnter(ctx)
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
      // 首跑修正（口径）: 10 lines × 20px ≈ 200px sits UNDER the 40% cap of
      // this window (≈287px) — fieldSizing:content grows the box with no
      // internal scrolling, which IS the correct product behavior. The
      // 「框内滚动」 leg needs content PAST the cap: keep typing real lines
      // until it is, then assert the cap + internal scroll.
      if (geo.scrollHeight <= geo.clientHeight) {
        for (let extra = 0; extra < 14; extra++) {
          await typeRealText(ctx, `overflow line ${extra + 1} with enough width to fill the row`)
          await typeShiftEnter(ctx)
          const now = await ctx.js<{ sh: number; ch: number; h: number; cap: number } | null>(`(() => {
            const ta = document.querySelector('[data-file-editor-mini-input] textarea')
            if (!ta) return null
            return { sh: ta.scrollHeight, ch: ta.clientHeight, h: Math.round(ta.getBoundingClientRect().height), cap: Number(document.querySelector('[data-testid="file-editor-mini-input"]')?.parentElement?.dataset.cap ?? 0) || 0 }
          })()`)
          if (now && now.sh > now.ch) break
        }
      }
      const scrolled = await ctx.js<{ sh: number; ch: number; h: number; cap: number } | null>(`(() => {
        const ta = document.querySelector('[data-file-editor-mini-input] textarea')
        if (!ta) return null
        const area = document.querySelector('[data-file-editor-layer]')?.parentElement
        const cap = area ? Math.max(32, Math.floor(area.getBoundingClientRect().height * 0.4)) : 0
        return { sh: ta.scrollHeight, ch: ta.clientHeight, h: Math.round(ta.getBoundingClientRect().height), cap }
      })()`)
      ctx.check('past the 40% cap the box keeps the cap and scrolls INSIDE', Boolean(scrolled && scrolled.sh > scrolled.ch && scrolled.h <= scrolled.cap + 1), scrolled)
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
    // 首跑修正: click-focus the textarea first (autoFocus dead here) and use
    // the insertText-backed Shift+Enter — same as UEE-04.
    await focusMiniInputTextarea(ctx)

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
    // 首跑修正（口径）: 12 lines × 20px ≈ 240px stays UNDER the 40% cap of
    // this window (≈287px) — keep typing real lines past the cap so the
    // 「到顶框内滚动」 state is actually reached (bounded at 30).
    for (let line = 1; line <= 30; line++) {
      await typeRealText(ctx, `growth line ${line} with some width so it wraps nicely`)
      if (line < 30) await typeShiftEnter(ctx)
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
    ctx.check('geometry tracked through all 12 lines (and past the cap)', observations.length >= 12, { count: observations.length })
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
