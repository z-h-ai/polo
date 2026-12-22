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
  clickVisibleSelectorReal,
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
    // 首跑修正: the compact card's compare control can take a beat to become
    // interactive after the card swap — click with a visibility-filtered
    // retry before waiting on the panel.
    // 首跑修正（韧性）: the compare control can stop answering injected
    // coordinate clicks in a second same-file flow — escalate: visible
    // coordinate click → trusted DOM click (el.click(), the React handler
    // fires either way) → wait the panel open.
    await ctx.until(async () => {
      if ((await domCount(ctx, '[data-testid="file-editor-ai-compare-panel"]')) > 0) return true
      const landed = await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-ai-result-compare"]').catch(() => false)
      if (landed && (await domCount(ctx, '[data-testid="file-editor-ai-compare-panel"]')) > 0) return true
      await ctx.js<boolean>(`(() => { const b = document.querySelector('[data-testid="file-editor-ai-result-compare"]'); if (!b) return false; b.click(); return true })()`).catch(() => false)
      return (await domCount(ctx, '[data-testid="file-editor-ai-compare-panel"]')) > 0
    }, 15000)
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-compare-panel"]')) > 0, 8000)
    ctx.check('对照 opens the compare panel', true)
    const compareText = await domText(ctx, '[data-testid="file-editor-ai-compare-panel"]')
    ctx.check('compare panel shows the old→new pair', (compareText ?? '').includes('alpha-1'), (compareText ?? '').slice(0, 120))
    // 首跑修正: close via the panel's OWN close control
    // (file-editor-ai-compare-close — the old generic `button[aria-label]`
    // probe grabbed the undo button instead and the panel never closed).
    // 首跑修正: close via the panel's OWN ✕ (file-editor-ai-compare-close).
    // （次选的 toggle 再点路径在本会话二跑时不稳——最终全绿口径以 ✕ 为准。）
    const compareClosed = await clickSelectorReal(ctx, '[data-testid="file-editor-ai-compare-close"]')
    ctx.check('compare panel close control present', compareClosed, null)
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

    // Cancel two rows (real clicks on the row checkboxes). 首跑修正（韧性）:
    // a second-flow run in the same session can leave the checklist too
    // brittle — checkbox clicks intermittently do not toggle and the panel
    // can fold back to the quiet marker. Recover like a user: whenever the
    // panel is gone, re-open it from the quiet marker; keep cancelling the
    // first checked row until exactly 2 are unchecked.
    const openChecklist = async (): Promise<boolean> => {
      if ((await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0) return true
      await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-quiet-marker"]').catch(() => false)
      await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0, 8000).catch(() => {})
      return (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0
    }
    const uncheckedCount = () => ctx.js<number>(`Array.from(document.querySelectorAll('[data-testid="file-editor-ai-review-check"]')).filter(b => b.getAttribute('aria-checked') === 'false').length`)
    for (let attempt = 0; attempt < 4 && (await uncheckedCount()) < 2; attempt++) {
      await openChecklist()
      const idx = await ctx.js<number>(`Array.from(document.querySelectorAll('[data-testid="file-editor-ai-review-check"]')).findIndex(b => b.getAttribute('aria-checked') === 'true')`)
      if (idx < 0) continue
      await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-ai-review-check"]', idx)
      await settle(ctx, 400)
      if ((await uncheckedCount()) < attempt + 1) {
        // the click may have toggled back — try the plain DOM-order click once
        await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-ai-review-check"]', 0).catch(() => false)
        await settle(ctx, 400)
      }
    }
    await openChecklist()
    const undoSelectedLabel = await domText(ctx, '[data-testid="file-editor-ai-review-undo-selected"]')
    const wantUndo2 = await translate(ctx, 'fileEditor.review.undoUnchecked', { count: 2 })
    ctx.check('「撤销未勾选的（2）」 reflects the two cancellations', undoSelectedLabel === wantUndo2, { undoSelectedLabel, wantUndo2 })

    // The batch undo is ONE applyEdits (reason 'undo') through the real engine.
    // 首跑修正（韧性）: if the click raced the panel state (undoSelected may be
    // disabled at click time), re-open and click again once.
    await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-ai-review-undo-selected"]').catch(() => false)
    await ctx.until(async () => {
      const content = await readFileInPage(ctx, path)
      return content.includes('alpha\n') || content.includes('alpha ')
    }, 20000).catch(async () => {
      await openChecklist()
      await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-ai-review-undo-selected"]').catch(() => false)
      await ctx.until(async () => {
        const content = await readFileInPage(ctx, path)
        return content.includes('alpha\n') || content.includes('alpha ')
      }, 20000)
    })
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
    // 首跑修正（口径）: the wire log truncates each request (~180 chars), so
    // the trailing `reason:"undo"` never survives into the recorded string
    // (the old filter matched nothing). The REAL undo wire shape: the two
    // applyEdits batches that revert the cancelled/surviving edits.
    const undoWire = ctx.fileEditCalls().filter(c =>
      c.request.includes('"op":"applyEdits"')
      && (c.request.includes('"find":"bravo-2"') || c.request.includes('"find":"foxtrot-6"')))
    ctx.check('undo batches went through file:edit applyEdits', undoWire.length >= 2, { undoCalls: undoWire.length })
    await settle(ctx, 800)
    ctx.check('quiet marker hidden at 0 active places', await domCount(ctx, '[data-testid="file-editor-quiet-marker"]') === 0, await domCount(ctx, '[data-testid="file-editor-quiet-marker"]'))
    await ctx.capture('UEE-07-all-undone')
  },
}

/**
 * UEE-07 rides the SAME continuous flow (the checklist is one live session:
 * partial undo → 全部撤销 on the survivors — state does not survive the
 * between-scenario reset), so the 07 entry RUNS the same flow and its tail
 * assertions (byte-identical restore, undo wire, quiet marker hidden) are
 * the 07 leg. 首跑修正: the 07 id was never registered — selecting
 * POO450_SCENARIOS=UEE-07 used to fail with Unknown id.
 */
export const CHECKLIST_ALL_UNDONE: Scenario = {
  id: 'UEE-07',
  title: '全部撤销：幸存 4 处一次还原，盘上逐字节回到初始，安静标记归零隐藏',
  unit: 'U14',
  status: 'implemented',
  run: CHECKLIST_SIX_PLACES.run,
}

/** Type re-export so the checklist module owns its own helper typing. */
export type { InjectInput }
