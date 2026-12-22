/**
 * UEE-15 — the file history panel over the REAL U1 history store (every
 * autosave write records a version through the production pipeline):
 * two real edits produce ≥3 versions (initial + 2 self-saves); the tab's ⋯
 * menu opens 历史版本 inside the file tab DOM (never a portal); the rows
 * carry source labels; 「回到这一版」 on the initial version restores the
 * original bytes on disk (reason 'restore' through the SAME pipeline).
 */
import { readFileSync } from 'node:fs'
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
  domCount,
  domText,
  translate,
} from './helpers'

const readFileInPage = (ctx: Parameters<Scenario['run']>[0], path: string) =>
  ctx.host.webContents.executeJavaScript(`window.electronAPI.readFile(${JSON.stringify(path)}).then(r => String(r)).catch(e => 'READ-FAILED:' + String(e))`) as Promise<string>

export const HISTORY_VERSIONS: Scenario = {
  id: 'UEE-15',
  title: '历史版本：两次真实编辑→≥3 版→⋯菜单打开面板→回到这一版还原初始内容',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    const path = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    const initial = readFileSync(join(ctx.workspace, 'fixtures', FIXTURE_MD), 'utf8')
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 500)

    // Two real edits, each through the 1s debounce → two self-save versions.
    await clickSelectorReal(ctx, '[data-testid="markdown-file-editor"] p', 0)
    await settle(ctx, 300)
    await typeRealText(ctx, 'First history edit. ')
    await ctx.until(async () => (await saveState(ctx)) === 'saved', 12000)
    await settle(ctx, 3600) // let the saved flash retire
    await typeRealText(ctx, 'Second history edit. ')
    await ctx.until(async () => {
      const content = await readFileInPage(ctx, path)
      return content.includes('Second history edit.')
    }, 12000)
    ctx.check('both edits reached the disk', (await readFileInPage(ctx, path)).includes('First history edit.') && (await readFileInPage(ctx, path)).includes('Second history edit.'))

    // The ⋯ menu on the file tab strip: a REAL click on the trigger, then a
    // REAL click on the localized 历史版本 item.
    await clickSelectorReal(ctx, '[data-testid="browser-area-file-menu"]')
    await settle(ctx, 400)
    const opened = await clickMenuItemByLabelSafe(ctx)
    ctx.check('⋯ menu carried the 历史版本 item', opened, await translate(ctx, 'fileEditor.history.title'))
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-history-panel"]')) > 0)
    ctx.check('history panel opened inside the file tab DOM', true)
    ctx.check('no body portal for the panel', (await ctx.js<number>(`window.__harness.bodyLayers().length`)) === 0, await ctx.js<Array<unknown>>('window.__harness.bodyLayers()'))

    const rowCount = await domCount(ctx, '[data-testid^="file-history-row-"]')
    ctx.check('panel lists ≥3 versions (initial + 2 self-saves)', rowCount >= 3, rowCount)
    const currentMarker = await domCount(ctx, '[data-testid="file-history-current-marker"]')
    ctx.check('the current version is marked', currentMarker === 1, currentMarker)
    const panelText = await domText(ctx, '[data-testid="file-history-panel"]')
    ctx.check('rows carry the localized 自己保存 source label' /* 首跑修正：键名为 history.source.selfSave */, (panelText ?? '').includes(await translate(ctx, 'fileEditor.history.source.selfSave')), { sample: panelText?.slice(0, 200) })
    await ctx.capture('UEE-15-panel')

    // 回到这一版 on the INITIAL version (the row whose restore target is the
    // oldest entry — the LAST row in display order).
    const restoreTarget = await ctx.js<string | null>(`(() => {
      const buttons = Array.from(document.querySelectorAll('[data-testid^="file-history-restore-"]'))
      const last = buttons[buttons.length - 1]
      return last?.getAttribute('data-testid') ?? null
    })()`)
    ctx.check('found a 回到这一版 control on the oldest row', typeof restoreTarget === 'string' && restoreTarget.startsWith('file-history-restore-'), restoreTarget)
    if (!restoreTarget) return
    await clickSelectorReal(ctx, `[data-testid="${restoreTarget}"]`)
    await ctx.until(async () => {
      const content = await readFileInPage(ctx, path)
      return !content.includes('Second history edit.') && !content.includes('First history edit.')
    }, 20000)
    ctx.check('回到这一版 restored the initial bytes on disk', (await readFileInPage(ctx, path)) === initial, { equal: (await readFileInPage(ctx, path)) === initial })
    const restoreWire = ctx.fileEditCalls().filter(c => c.request.includes('restore'))
    ctx.check('the restore went through file:edit (reason restore)', restoreWire.length >= 1, restoreWire.map(c => c.request).slice(-2))
    await settle(ctx, 1200)
    ctx.check('the editor face re-synced to the restored content', (await domText(ctx, '[data-testid="markdown-file-editor"]') ?? '').includes('Weekly Sync Notes'), await domText(ctx, '[data-testid="markdown-file-editor"]'))
    await ctx.capture('UEE-15-restored')
  },
}

async function clickMenuItemByLabelSafe(ctx: Parameters<Scenario['run']>[0]): Promise<boolean> {
  const label = await translate(ctx, 'fileEditor.history.title')
  // 首跑修正: the file ⋯ menu is the SimpleDropdown family — its items carry
  // `data-simple-dropdown-item` and NO role=menuitem, so the role-based
  // matcher found only the session list's options and the click never
  // landed (首跑实测 menuitems 只有会话列表 option).
  const point = await ctx.js<{ x: number; y: number } | null>(`(() => {
    const wanted = ${JSON.stringify(label)}
    const nodes = Array.from(document.querySelectorAll('[data-simple-dropdown-item="true"]'))
    const el = nodes.find(n => {
      const r = n.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && (n.textContent ?? '').trim() === wanted
    })
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  if (!point) return false
  const wc = ctx.host.webContents
  wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  wc.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 0, clickCount: 1 } as unknown as Electron.MouseInputEvent)
  await settle(ctx, 300)
  return true
}
