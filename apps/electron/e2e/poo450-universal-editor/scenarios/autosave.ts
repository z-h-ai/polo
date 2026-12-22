/**
 * UEE-25 — io-error 「未保存」 recovery: the structured write fault (the
 * fixture answers the REAL pipeline contract's io-error shape WITHOUT faking
 * the pipeline) drives the autosave machine into `failed`, the chip shows
 * 「未保存」, the backoff retries burn the armed faults, and the FIRST write
 * after the fault clears restores 「已保存」 and the disk truth. Content is
 * never lost across the whole arc.
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  openFileTab,
  waitFor,
  waitForFileTab,
  clickSelectorReal,
  typeRealText,
  settle,
  saveState,
  domText,
  translate,
  editorSnapshot,
} from './helpers'

const readFileInPage = (ctx: Parameters<Scenario['run']>[0], path: string) =>
  ctx.host.webContents.executeJavaScript(`window.electronAPI.readFile(${JSON.stringify(path)}).then(r => String(r)).catch(e => 'READ-FAILED:' + String(e))`) as Promise<string>

export const AUTOSAVE_IO_ERROR_RETRY: Scenario = {
  id: 'UEE-25',
  title: 'io-error「未保存」：结构化故障→退避重试→故障解除自动恢复已保存、内容不丢',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 500)

    // Arm TWO structured io-error answers, then type for real.
    ctx.configureWriteFault({ operation: 'write', errno: 'EACCES', remainingFailures: 2 })
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 300)
    await typeRealText(ctx, 'Unsaved probe. ')

    // 1s debounce → write → structured io-error → failed + 「未保存」.
    await ctx.until(async () => (await saveState(ctx)) === 'unsaved', 8000)
    const unsavedLabel = await domText(ctx, '[data-testid="file-editor-save-status"]')
    const wantUnsaved = await translate(ctx, 'fileEditor.save.unsaved')
    ctx.check('failed write shows the 「未保存」 chip', unsavedLabel === wantUnsaved, { unsavedLabel, wantUnsaved })
    const failedSnap = await editorSnapshot(ctx, path)
    ctx.check('registry failure carries the structured io-error shape', failedSnap?.failure?.kind === 'io-error' && (failedSnap.failure as { errno?: string | null }).errno === 'EACCES', failedSnap?.failure)
    ctx.check('content survived the failure (hasUnwrittenChanges)', failedSnap?.hasUnwrittenChanges === true, failedSnap?.hasUnwrittenChanges)
    ctx.check('the failed call really reached the pipeline', ctx.fileWriteCalls().some(c => c.outcome.startsWith('fault')), ctx.fileWriteCalls().map(c => c.outcome))

    // Backoff attempt 1 (1s) burns the second fault — still 「未保存」.
    await ctx.until(async () => ctx.fileWriteCalls().filter(c => c.outcome.startsWith('fault')).length >= 2, 10000)
    await settle(ctx, 400)
    ctx.check('backoff attempt 1 re-failed (fault 2 burned)', (await saveState(ctx)) === 'unsaved', await saveState(ctx))

    // Disarm; the next scheduled backoff attempt (2s) writes for real.
    ctx.configureWriteFault(null)
    await ctx.until(async () => (await saveState(ctx)) === 'saved', 15000)
    const savedLabel = await domText(ctx, '[data-testid="file-editor-save-status"]')
    const wantSaved = await translate(ctx, 'fileEditor.save.saved')
    ctx.check('recovery shows the 「已保存」 chip', savedLabel === wantSaved, { savedLabel, wantSaved })
    const recoveredSnap = await editorSnapshot(ctx, path)
    ctx.check('registry returned to clean', recoveredSnap?.savePhase === 'clean' && recoveredSnap?.retryAttempt === 0, { phase: recoveredSnap?.savePhase, retries: recoveredSnap?.retryAttempt })
    ctx.check('disk truth carries the recovered content', (await readFileInPage(ctx, path)).includes('Unsaved probe.'))

    // The 3s saved-flash hides the chip again.
    await settle(ctx, 3600)
    ctx.check('the saved flash hides after 3s', (await saveState(ctx)) === null, await saveState(ctx))
    await ctx.capture('UEE-25-recovered')
  },
}
