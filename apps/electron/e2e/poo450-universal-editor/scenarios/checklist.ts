/**
 * UEE-06 + UEE-07 — the checkbox review checklist over a REAL 6-place text
 * edit. The `edits` go through the PRODUCTION engine first (whole-file
 * replace ops on 评审清单.md — the TS text engine, no python needed), the REAL
 * change records ride the synthetic `file_edit_result` event, so the card,
 * the compare panel, the quiet marker and the checklist all render from
 * production truth.
 *
 * UEE-06: result card → 对照 → quiet marker opens the checklist with all 6
 * rows checked → cancel 2 → 「撤销未勾选的（2）」 restores EXACTLY those two
 * on disk, the other 4 stay → the panel re-renders with 4 rows.
 * UEE-07: 「全部撤销」 restores the rest — disk content back to the original,
 * quiet marker count 0 (hidden), no skipped rows.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_RULE_MD,
  openFileTab,
  waitFor,
  waitForFileTab,
  domText,
  domCount,
  clickSelectorReal,
  settle,
  translate,
  applyAndInject,
  type InjectInput,
} from './helpers'
import type { FileEditOp } from '@polo-ai/shared/protocol'

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']

function sixPlaceEdits(): FileEditOp[] {
  return WORDS.map((word, index) => ({
    anchor: { kind: 'whole-file' },
    find: word,
    set: { text: `${word}-${index + 1}` },
    point: `point-${index + 1}`,
  })) as unknown as FileEditOp[]
}

/** The workspace file's disk truth (main laid the fixture here). */
function originalContent(ctx: { workspace: string }): string {
  return readFileSync(join(ctx.workspace, 'fixtures', FIXTURE_RULE_MD), 'utf8')
}

const readFileInPage = (ctx: ScenarioContextForRead, path: string) =>
  ctx.host.webContents.executeJavaScript(`window.electronAPI.readFile(${JSON.stringify(path)}).then(r => String(r)).catch(e => 'READ-FAILED:' + String(e))`) as Promise<string>

type ScenarioContextForRead = Parameters<Scenario['run']>[0]

async function waitQuietCount(ctx: ScenarioContextForRead, count: number): Promise<void> {
  await ctx.until(async () => {
    const label = await translate(ctx, 'fileEditor.quiet.label', { count })
    return (await domText(ctx, '[data-testid="file-editor-quiet-marker-label"]')) === label
  })
}

export const CHECKLIST_SIX_PLACES: Scenario = {
  id: 'UEE-06',
  title: '勾选式清单：6 处注入→对照→取消两处→撤销未勾选的（2）→两处还原其余保留',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_RULE_MD)
    const before = originalContent(ctx)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_RULE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')

    // The real engine applies 6 whole-file replacements; the real records ride
    // the injected event (status applied, rev of the post-edit file).
    const event = await applyAndInject(ctx, path, sixPlaceEdits(), { note: '六处验收替换' }) as { status?: string; changes?: unknown[] }
    ctx.check('applyAndInject came back applied with 6 records', event?.status === 'applied' && Array.isArray(event.changes) && event.changes.length === 6, { status: event?.status, count: event?.changes?.length })

    // The result card opens with the compact face; the quiet marker counts 6.
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-result-card"]')) > 0)
    ctx.check('result card opened for the applied event', true)
    await waitQuietCount(ctx, 6)
    ctx.check('quiet marker counts 6 active places', true)

    // 对照 — the compare panel shows the old/new pair, then back to the card.
    await clickSelectorReal(ctx, '[data-testid="file-editor-ai-result-compare"]')
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-compare-panel"]')) > 0)
    ctx.check('对照 opens the compare panel', true)
    const compareText = await domText(ctx, '[data-testid="file-editor-ai-compare-panel"]')
    ctx.check('compare panel shows the old→new pair', (compareText ?? '').includes('alpha-1'), (compareText ?? '').slice(0, 120))
    await clickSelectorReal(ctx, '[data-testid="file-editor-ai-compare-undo"]', 0).catch(() => false)
    // The compare panel's ✕ (file-editor-ai-compare panel close) — close via
    // its own close control when present, else Esc through the card's rules.
    const compareClose = await ctx.js<boolean>(`(() => {
      const panel = document.querySelector('[data-testid="file-editor-ai-compare-panel"]')
      if (!panel) return false
      const btn = panel.querySelector('[data-testid="file-editor-ai-review-close"], button[aria-label]')
      if (!btn) return false
      ;(btn as HTMLElement).click()
      return true
    })()`)
    if (!compareClose) await clickSelectorReal(ctx, '[data-testid="file-editor-ai-result-compare"]', 0)
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-compare-panel"]')) === 0)
    ctx.check('compare panel closed back to the compact card', (await domCount(ctx, '[data-testid="file-editor-ai-result-card"]')) > 0)

    // 点开即清单 — the quiet marker IS the entry.
    await clickSelectorReal(ctx, '[data-testid="file-editor-quiet-marker"]')
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0)
    const title = await domText(ctx, '[data-testid="file-editor-ai-review-title"]')
    const wantTitle = await translate(ctx, 'fileEditor.review.title', { count: 6 })
    ctx.check('checklist title counts all 6 places', title === wantTitle, { title, wantTitle })
    ctx.check('six rows rendered', await domCount(ctx, '[data-testid="file-editor-ai-review-row"]') === 6, await domCount(ctx, '[data-testid="file-editor-ai-review-row"]'))
    const checkedStates = await ctx.js<boolean[]>(`Array.from(document.querySelectorAll('[data-testid="file-editor-ai-review-check"]')).map(b => b.getAttribute('aria-checked') === 'true')`)
    ctx.check('every row ships checked (勾着的保留)', checkedStates.length === 6 && checkedStates.every(Boolean), checkedStates)

    // Cancel two rows (real clicks on the row checkboxes).
    await clickSelectorReal(ctx, '[data-testid="file-editor-ai-review-check"]', 0)
    await settle(ctx, 200)
    await clickSelectorReal(ctx, '[data-testid="file-editor-ai-review-check"]', 1)
    await settle(ctx, 300)
    const undoSelectedLabel = await domText(ctx, '[data-testid="file-editor-ai-review-undo-selected"]')
    const wantUndo2 = await translate(ctx, 'fileEditor.review.undoUnchecked', { count: 2 })
    ctx.check('「撤销未勾选的（2）」 reflects the two cancellations', undoSelectedLabel === wantUndo2, { undoSelectedLabel, wantUndo2 })

    // The batch undo is ONE applyEdits (reason 'undo') through the real engine.
    await clickSelectorReal(ctx, '[data-testid="file-editor-ai-review-undo-selected"]')
    await ctx.until(async () => {
      const content = await readFileInPage(ctx, path)
      return content.includes('alpha\n') || content.includes('alpha ')
    }, 20000)
    await settle(ctx, 600)

    const afterPartial = await readFileInPage(ctx, path)
    ctx.check('cancelled place 1 restored on disk', afterPartial.includes('alpha') && !afterPartial.includes('alpha-1'), { has: afterPartial.includes('alpha') })
    ctx.check('cancelled place 2 restored on disk', afterPartial.includes('bravo') && !afterPartial.includes('bravo-2'), {})
    ctx.check('kept places 3-6 survive on disk', ['charlie-3', 'delta-4', 'echo-5', 'foxtrot-6'].every(w => afterPartial.includes(w)), { sample: afterPartial.split('\n').slice(0, 6) })

    // The panel re-renders with the 4 survivors; the quiet marker counts 4.
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-row"]')) === 4)
    ctx.check('checklist re-renders with the 4 remaining rows', true)
    await waitQuietCount(ctx, 4)
    ctx.check('quiet marker counts the 4 kept places', true)
    await ctx.capture('UEE-06-partial-undo')

    // ── UEE-07 continues here: 全部撤销 on the survivors. ──
    await clickSelectorReal(ctx, '[data-testid="file-editor-ai-review-undo-all"]')
    await ctx.until(async () => {
      const content = await readFileInPage(ctx, path)
      return content === before
    }, 20000)
    ctx.check('全部撤销 restored the original file byte-for-byte', true)
    const undoWire = ctx.fileEditCalls().filter(c => c.request.includes('"reason":"undo"') || c.request.includes("'undo'") || c.request.includes('undo'))
    ctx.check('undo batches went through file:edit applyEdits', undoWire.length >= 2, { undoCalls: undoWire.length })
    await settle(ctx, 800)
    ctx.check('quiet marker hidden at 0 active places', await domCount(ctx, '[data-testid="file-editor-quiet-marker"]') === 0, await domCount(ctx, '[data-testid="file-editor-quiet-marker"]'))
    await ctx.capture('UEE-07-all-undone')
  },
}

/** Type re-export so the checklist module owns its own helper typing. */
export type { InjectInput }
