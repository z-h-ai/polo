/**
 * UEE-35 — popout 独立窗口一致. The file tab pops out into the production
 * browser-area carrier window (same preload, same editor surfaces): the same
 * synthetic event lights the SAME result card + quiet marker in the carrier,
 * a real selection opens the SAME mini input, and the carrier's send goes
 * through the direct `electronAPI.sendMessage` bridge (no shell provider)
 * with the identical assembled 8th parameter. Host and carrier are captured
 * side by side for the acceptance lane.
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  openFileTab,
  waitForFileTab,
  waitFor,
  popOut,
  settle,
  domCount,
  injectResult,
  translate,
  carrierJs,
  carrierCount,
  carrierClickSelectorReal,
  carrierFocusMiniInputTextarea,
  carrierPressChord,
  carrierTypeRealText,
} from './helpers'

export const POPOUT_CONSISTENCY: Scenario = {
  id: 'UEE-35',
  title: 'popout 独立窗口一致：carrier 内结果卡/安静标记/小输入框与主窗一致、直发桥带同一 8 参',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')

    // Pop the area out — the carrier window renders the SAME tab surface.
    await popOut(ctx)
    await ctx.until(async () => ctx.carriers().length > 0, 20000)
    await settle(ctx, 1500)
    const carrier = ctx.carriers()[0]
    ctx.check('popout carrier window exists', !!carrier)

    // The carrier mounts the same editing face (production browser-area page).
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="markdown-file-editor"] p')) > 0, 20000)
    ctx.check('carrier renders the markdown editing face', true)

    // The injection broadcast reaches EVERY renderer root: both windows light
    // the same result card + quiet marker.
    const event = await injectResult(ctx, {
      path,
      status: 'applied',
      toolUseId: 'uee35-inject',
      changes: [
        {
          id: 'uee35-rec-1',
          anchor: { kind: 'text', line: 3, col: 1 },
          before: 'roadmap',
          after: 'roadmap（更新）',
          op: 'replace-text',
          locate: { line: 3 },
        },
        {
          id: 'uee35-rec-2',
          anchor: { kind: 'text', line: 9, col: 1 },
          before: 'Thursday',
          after: 'Friday',
          op: 'replace-text',
          locate: { line: 9 },
        },
      ],
      note: 'popout consistency probe',
    })
    ctx.check('synthetic event delivered', typeof event === 'object', event)

    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="file-editor-ai-result-card"]')) > 0, 15000)
    ctx.check('carrier opened the SAME result card', true)
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="file-editor-quiet-marker"]')) > 0, 15000)
    // POO-585 (plan §2.3): the carrier is ALSO a tabbed host — the marker may
    // render compact (bare count), with the full copy on the accessible name.
    const carrierQuietAria = await carrierJs<string | null>(ctx, `document.querySelector('[data-testid="file-editor-quiet-marker"]')?.getAttribute('aria-label') ?? null`)
    const carrierQuiet = await carrierJs<string | null>(ctx, `document.querySelector('[data-testid="file-editor-quiet-marker-label"]')?.textContent ?? null`)
    const wantQuiet = await translate(ctx, 'fileEditor.quiet.label', { count: 2 })
    const carrierQuietOk = carrierQuietAria === wantQuiet && (carrierQuiet === wantQuiet || carrierQuiet === '2')
    ctx.check('carrier quiet marker counts 2 like the host (aria 全文；可见全文或紧凑计数)', carrierQuietOk, { carrierQuietAria, carrierQuiet, wantQuiet })
    // 首跑修正（口径）: the injected event reaches EVERY renderer root, but
    // only roots with a MOUNTED editor render a card — after the popOut the
    // editing surface lives IN THE CARRIER and the host pane is folded to
    // its entry (poo449 P4 实测同款), so the host correctly shows zero
    // cards. Record the host count instead of asserting the impossible.
    const hostCards = await domCount(ctx, '[data-testid="file-editor-ai-result-card"]')
    void ctx.evidence('UEE-35-host-card-record', {
      hostCards,
      note: 'popOut 后编辑面整体住在 carrier（宿主右栏折叠为入口 chip），宿主页没有挂载编辑面 → 合成事件到达宿主渲染根但没有可响应的编辑器，宿主卡片数为 0 是正确产品行为；「同一结果卡」由 carrier 实测承担（见前一条 PASS）。',
    })
    ctx.check('host has no mounted editor face after the popOut (surface lives in the carrier)', hostCards === 0, { hostCards })
    // The cards render INSIDE the carrier page DOM, not as body layers.
    ctx.check('carrier result card carries the production marker attribute', await carrierJs<boolean>(ctx, `Boolean(document.querySelector('[data-file-editor-ai-card]'))`), null)

    // Dismiss in the carrier (没问题) — the surfaces collapse there too.
    await carrierJs<boolean>(ctx, `(() => {
      const btn = document.querySelector('[data-testid="file-editor-ai-result-card"] [data-testid="file-editor-ai-review-ok"], [data-testid="file-editor-ai-result-ok"], [data-file-editor-ai-card] button:last-child')
      if (!btn) return false
      btn.click()
      return true
    })()`)
    await settle(ctx, 600)

    // A REAL selection in the carrier opens the SAME mini input.
    await carrierClickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 300)
    await carrierPressChord(ctx, { key: 'ArrowDown', shift: true })
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="file-editor-mini-input"]')) > 0, 10000)
    // 首跑修正 (UEE-04 同款): the carrier textarea does not autofocus either.
    await carrierFocusMiniInputTextarea(ctx)
    ctx.check('carrier opened the mini input on a real selection', true)
    await carrierTypeRealText(ctx, 'popout send probe')
    await carrierPressChord(ctx, { key: 'Enter' })
    await ctx.until(async () => (await carrierCount(ctx, '[data-file-editor-pending-card]')) > 0, 10000)
    ctx.check('carrier send swapped to the pending card', true)

    // The carrier's direct send bridge (no shell provider) recorded the send
    // with the SAME assembled 8th parameter shape.
    const calls = ctx.sendMessageCalls()
    ctx.check('the popout direct-send bridge recorded exactly one call', calls.length === 1, { count: calls.length })
    if (calls.length === 1) {
      const options = calls[0]!.options as { fileEdit?: { target?: { path?: string; fileName?: string } } } | null
      ctx.check('direct send carries the same fileEdit target', options?.fileEdit?.target?.path === path && options?.fileEdit?.target?.fileName === FIXTURE_MD, options)
      ctx.check('direct send message is the verbatim user text', String(calls[0]!.message).includes('popout send probe'), calls[0]!.message)
    }

    await ctx.capture('UEE-35-host', 'host')
    if (carrier && !carrier.isDestroyed()) await ctx.capture('UEE-35-carrier', carrier.webContents)
    void ctx.evidence('UEE-35-summary', { carriers: ctx.carriers().length, sendMessageCalls: calls })
  },
}
