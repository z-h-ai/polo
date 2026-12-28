/**
 * UEE-28 — the plan-mode card. The project session seeded with the
 * `planMode: true` overlay (PUI-05 — no retired 'safe' base mode) opens its
 * project file reference tab (the pc fixture world): production reads the
 * gate off the session metadata (ProjectFileTabContent → planMode), shows the
 * read-only plan notice, and the editor mount learns planMode through the
 * same path. A real point-and-say send then swaps the pending card for the
 * 「当前是计划模式」 card with the 「去对话里看方案」 entry — and NO write ever
 * reaches the pipeline.
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  SESSION_PLAN_MODE,
  gotoSession,
  openProjectFileTab,
  waitFor,
  clickSelectorReal,
  selectViaKeyboard,
  typeRealText,
  pressChord,
  settle,
  domCount,
  domText,
  translate,
  sendLog,
  focusMiniInputTextarea,
} from './helpers'

const ASSET_ID = 'as-450-notes'
const PRODUCT_SPACE_ID = 'ps-apollo'
const PROJECT_ID = 'prj-apollo-main'

export const PLAN_MODE_CARD: Scenario = {
  id: 'UEE-28',
  title: '计划模式卡：planMode 覆盖会话项目文件页签只读提示、指着说发出后换方案卡、文件零写入',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    // Land on the plan-overlay session (production reads the gate off the session).
    await gotoSession(ctx, SESSION_PLAN_MODE)
    await settle(ctx, 600)

    // Open the project reference tab — the fixture downloads 会议纪要.md into
    // the production folder layout and the tab binds the local copy.
    await openProjectFileTab(
      ctx,
      { type: 'project-file', id: ASSET_ID, productSpaceId: PRODUCT_SPACE_ID, projectId: PROJECT_ID },
      SESSION_PLAN_MODE,
      '会议纪要.md',
    )
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="browser-area-file-project"]'))`), 20000)
    await ctx.until(async () => (await domCount(ctx, '[data-testid="browser-area-file-project-downloading"]')) === 0, 20000)
    await waitFor(ctx, '[data-testid="browser-area-file-project-readonly-notice"]')
    const notice = await domText(ctx, '[data-testid="browser-area-file-project-readonly-notice"]')
    const wantNotice = await translate(ctx, 'fileEditor.readOnly.planMode')
    ctx.check('plan-mode read-only notice rides the tab top', notice?.includes(wantNotice) === true, { notice, wantNotice })

    // The editing face still mounts (plan mode suppresses ASSISTANT writes,
    // not the user's direct edit) — the point-and-say send must go out.
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p', 20000)
    await settle(ctx, 500)

    // A real selection opens the mini input; the send swaps the pending card
    // for the plan-mode card.
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 300)
    await selectViaKeyboard(ctx, { down: 1 })
    await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="file-editor-mini-input"]'))`))
    // 首跑修正 (UEE-04 同款): click-focus the textarea first — an unfocused
    // char event lands in the contentEditable and closes the card.
    await focusMiniInputTextarea(ctx)
    await typeRealText(ctx, 'plan mode probe instruction')
    await pressChord(ctx, { key: 'Enter' })
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-plan-mode-card"]')) > 0)
    ctx.check('the send swapped the pending card for the plan-mode card', true)
    const cardText = await domText(ctx, '[data-testid="file-editor-ai-plan-mode-card"]')
    ctx.check('plan-mode card carries the localized 方案 copy', (cardText ?? '').length > 0, cardText)
    const openEntry = await domCount(ctx, '[data-testid="file-editor-ai-plan-mode-open"]')
    ctx.check('「去对话里看方案」 entry present', openEntry === 1, openEntry)

    // The send REACHED the bridge (with the project target), but the file has
    // ZERO writes and ZERO edit calls.
    const log = await sendLog(ctx)
    const entry = log[log.length - 1]
    ctx.check('the plan-mode send reached the shell bridge', log.length === 1, { count: log.length })
    if (entry) {
      const target = (entry.fileEditSend as { fileEdit?: { target?: { project?: { assetId?: string } } } } | null)?.fileEdit?.target
      ctx.check('the project identity rides the send target', target?.project?.assetId === ASSET_ID, target)
    }
    ctx.check('plan mode wrote NOTHING (zero fileWriteText calls)', ctx.fileWriteCalls().length === 0, ctx.fileWriteCalls().map(c => c.outcome))
    ctx.check('plan mode fired NO engine apply (zero applyEdits)', !ctx.fileEditCalls().some(c => c.request.includes('applyEdits')), ctx.fileEditCalls().map(c => c.request))
    await ctx.capture('UEE-28-plan-card')
  },
}
