/**
 * UEE-08 — the quiet marker + ⌘Z on an OFFICE surface (the file-level change
 * set stack; MD/text keep their editor's own undo, so the capture is
 * office/pdf-only by design).
 *
 * The scenario runs on the pptx deck with a REAL engine round trip when the
 * python office runtime is available on the machine:
 * - applyAndInject performs the title replacement on slide 3 (shapeId read
 *   from the committed fixture) through the production engine, then the real
 *   record rides the synthetic event → the quiet marker counts 1;
 * - a REAL ⌘Z (sendInputEvent, no application menu in front of it) must fire
 *   exactly one `applyEdits(reason 'undo')` and the deck's title is restored
 *   byte-true, the quiet marker disappears.
 * On a machine WITHOUT the office runtime the apply comes back
 * `engine-unavailable` → the injected event carries status 'failed' → the
 * FAILURE card is the production-correct face (no change set, no quiet
 * marker), and the scenario asserts the capture gate negatively: ⌘Z with no
 * active change sets fires NO applyEdits. Both branches are recorded in the
 * evidence (`engineAvailable`), neither skips.
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_PPTX,
  openFileTab,
  waitForFileTab,
  waitFor,
  settle,
  domCount,
  domText,
  pressChord,
  translate,
  applyAndInject,
  toasts,
} from './helpers'
import type { FileEditOp } from '@polo-ai/shared/protocol'

/** The committed deck's slide 3 title (shape id from slide3.xml cNvPr). */
const SLIDE_INDEX = 2
const SHAPE_ID = '2'
const FIND_TEXT = '预算总览'
const REPLACEMENT = '预算总览（修订）'

export const QUIET_MARKER_CMD_Z: Scenario = {
  id: 'UEE-08',
  title: '安静标记 + ⌘Z：office 改动集栈（引擎可用=真实撤销；不可用=失败卡+捕获门负断言）',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_PPTX)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_PPTX)
    // The pptx viewer needs a moment to render the deck (poo449 P1 timing).
    await settle(ctx, 2500)

    const op: FileEditOp = {
      anchor: { kind: 'pptx', slideIndex: SLIDE_INDEX, shapeId: SHAPE_ID, shapeName: 'Title 3' },
      find: FIND_TEXT,
      set: { text: REPLACEMENT },
    } as unknown as FileEditOp

    const event = await applyAndInject(ctx, path, [op]) as { status?: string; changes?: Array<{ id?: string }>; notDone?: unknown[] }
    const engineAvailable = event?.status === 'applied' && Array.isArray(event.changes) && event.changes.length > 0
    ctx.check('injection outcome recorded (engineAvailable in evidence)', typeof event?.status === 'string', { status: event?.status, notDone: event?.notDone })
    void ctx.evidence('UEE-08-engine', { engineAvailable, status: event?.status, notDone: event?.notDone })

    if (engineAvailable) {
      // Full branch: quiet marker counts 1, real ⌘Z really restores.
      await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-quiet-marker"]')) > 0)
      // POO-585 (plan §2.3): inside the tabbed host the layout ladder may ask
      // for the COMPACT marker (badge + bare count). The FULL localized text
      // then lives only on the accessible name (aria-label/title, UEV-15's
      // same discipline); the visible label span carries the bare count.
      const aria = await ctx.js<string | null>(`document.querySelector('[data-testid="file-editor-quiet-marker"]')?.getAttribute('aria-label') ?? null`)
      const want = await translate(ctx, 'fileEditor.quiet.label', { count: 1 })
      const visibleLabel = await domText(ctx, '[data-testid="file-editor-quiet-marker-label"]')
      ctx.check(
        'quiet marker counts the single office change (aria = full 文案; visible = full 文案或紧凑计数)',
        aria === want && visibleLabel !== null && visibleLabel.length > 0,
        { aria, want, visibleLabel },
      )
      ctx.check('result card opened for the applied office edit', await domCount(ctx, '[data-testid="file-editor-ai-result-card"]') > 0, await domCount(ctx, '[data-testid="file-editor-ai-result-card"]'))

      const beforeUndo = ctx.fileEditCalls().filter(c => c.request.includes('undo')).length
      await pressChord(ctx, { key: 'z', meta: true })
      await ctx.until(async () => ctx.fileEditCalls().filter(c => c.request.includes('undo')).length > beforeUndo, 30000)
      ctx.check('⌘Z fired exactly one applyEdits(reason undo)', ctx.fileEditCalls().filter(c => c.request.includes('undo')).length === beforeUndo + 1, ctx.fileEditCalls().map(c => c.request).slice(-3))

      // The undo runs through the python engine — wait for the registry truth
      // to mark the record undone (the quiet marker count drops to 0).
      await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-quiet-marker"]')) === 0, 30000)
      ctx.check('undo marked the record done → quiet marker hidden', true)
      await settle(ctx, 1200)
      const restored = await ctx.js<string>(`(() => {
        const pages = Array.from(document.querySelectorAll('[data-slide-index]'))
        const page = pages.find(p => p.getAttribute('data-slide-index') === '2')
        return page?.textContent ?? ''
      })()`)
      ctx.check('slide 3 title restored on the rendered deck', restored.includes(FIND_TEXT) && !restored.includes(REPLACEMENT), { sample: restored.slice(0, 80) })
      await ctx.capture('UEE-08-undone')
    } else {
      // Engine-unavailable branch (production-correct failure face): the
      // failure card renders, NO change set exists, so NO quiet marker and
      // ⌘Z must not emit any applyEdits (the capture gate).
      await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-failed-card"]')) > 0)
      ctx.check('engine-unavailable surfaced the failure card', true)
      const retry = await domCount(ctx, '[data-testid="file-editor-ai-failed-retry"]')
      ctx.check('failure card carries the 重试 entry', retry === 1, retry)
      ctx.check('no quiet marker without an applied change set', await domCount(ctx, '[data-testid="file-editor-quiet-marker"]') === 0, await domCount(ctx, '[data-testid="file-editor-quiet-marker"]'))

      const beforeUndo = ctx.fileEditCalls().filter(c => c.request.includes('undo')).length
      await pressChord(ctx, { key: 'z', meta: true })
      await settle(ctx, 900)
      const afterUndo = ctx.fileEditCalls().filter(c => c.request.includes('undo')).length
      ctx.check('⌘Z with no active change sets fires NO applyEdits (capture gate)', afterUndo === beforeUndo, { beforeUndo, afterUndo })
      await ctx.capture('UEE-08-engine-unavailable')
      void toasts(ctx)
    }
  },
}
