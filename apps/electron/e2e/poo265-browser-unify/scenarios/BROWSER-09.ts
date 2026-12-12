/**
 * BROWSER-09 (U5, C1-A) 助手生成界面：出现应用页签；不再出现「画布 | 浏览器」切换条；⋯ 菜单四项（POO-341），「保存到本机」仍可用。
 *
 * 通过 GenUiAppCard 的同一条 CustomEvent 路径（`craft:open-genui-canvas` →
 * GenUiCanvasBridge → `browserArea.openCanvasTab`）打开应用页签，断言：
 * - 应用页签出现并激活，右栏展开（Spec D10「新建 / 切换 + 展开右栏」）；
 * - 「画布 | 浏览器」切换条不再出现（DOM 查询为空）；
 * - 载体挂载（native-canvas-surface 槽 + 真实 BrowserView 载体）；
 * - ⋯ 菜单恰有 刷新 / 保存到本机 / 保存到空间 / 回到对话中显示 四项
 *   （按 testid 断言，无第五项）；「保存到本机」走到安装流程的 IPC（audit 腿
 *   `browserArea.pinCanvasTab` + 渲染端 install/open 腿），不真的安装；
 * - 切到别的标签页再切回，guest 内状态保留（在 guest 里写一个变量再读）。
 * 状态只读自宿主页 `window.__harness`（镜像 + DOM 查询），无语言假设。
 */
import type { Scenario } from './types'
import { delay, until, untilValue } from './helpers'

export const browser09: Scenario = {
  id: 'BROWSER-09',
  title: "助手生成界面：出现应用页签；不再出现「画布 | 浏览器」切换条；⋯ 菜单四项，「保存到本机」仍可用",
  unit: "U5",
  status: 'implemented',
  async run(ctx) {
    const hostJs = (expr: string) => ctx.host.webContents.executeJavaScript(expr) as Promise<unknown>
    const state = () => hostJs('window.__harness.state()') as Promise<Record<string, unknown>>
    const canvasDom = () => hostJs('window.__harness.canvasDom()') as Promise<Record<string, unknown>>

    try {
      // ── 1. 助手生成界面 → 画布标签页出现并激活，右栏展开 ──
      await hostJs('window.__harness.openCanvas()')
      await until(async () => {
        const s = await state()
        const tabs = s.tabs as Array<Record<string, unknown>>
        return tabs.some(t => t.kind === 'canvas')
      }, 15000)
      await until(async () => {
        const s = await state()
        const tabs = s.tabs as Array<Record<string, unknown>>
        const canvas = tabs.find(t => t.kind === 'canvas')!
        const app = canvas.app as Record<string, unknown> | null
        return s.activeTabId === canvas.id && Boolean(app && app.appId === 'poo265-canvas')
      }, 15000)
      const afterOpen = await state()
      const canvasTab = (afterOpen.tabs as Array<Record<string, unknown>>).find(t => t.kind === 'canvas')!
      const app = canvasTab.app as Record<string, unknown>
      ctx.check('canvas tab opened via openCanvasTab and active', afterOpen.activeTabId === canvasTab.id, { canvasTabId: canvasTab.id, app })
      ctx.check('canvas tab mirrors the app bundle', Boolean(app && app.appId === 'poo265-canvas' && app.indexPath), { app })
      ctx.check('area expanded (entry toggle visible)', Boolean((afterOpen.entry as Record<string, unknown>).toggle), { entry: afterOpen.entry })

      // ── 2. 「画布 | 浏览器」切换条不再出现 ──
      await until(async () => {
        const dom = await canvasDom()
        return Boolean(dom.slot) && Boolean(dom.carrier)
      }, 15000)
      const dom1 = await canvasDom()
      ctx.check('no canvas/browser switch strip (Spec D10)', dom1.switchStrip === false, dom1)
      ctx.check('canvas content slot renders', dom1.slot === true, dom1)
      ctx.check('native canvas carrier mounted', dom1.carrier === true, dom1)
      ctx.check('address bar shows the app title + vN read-only', typeof dom1.address === 'string' && (dom1.address as string).includes('POO265 画布夹具') && dom1.version === 'v1', { address: dom1.address, version: dom1.version })

      // ── 3. guest 写一个变量（稍后切回读取）──
      // The REAL carrier is Main-side (canvasPane.embed → CanvasPopupManager's
      // BrowserView + its guest <webview>) and exists only after the carrier
      // page loaded — later than the DOM placeholder asserted above: on the
      // merged tree the pane remounts with the area (AppShell mount rule) and
      // its width spring delays the first non-zero rect, so the first embed
      // lands well after `native-canvas-surface` renders. The old eval raced
      // that carrier and threw 'guest webContents not found' — wait for the
      // guest page itself (existence, then its parsed draft input).
      await until(() => ctx.canvasCarrierReady(), 30000)
      ctx.check('real canvas carrier is up (guest webContents reachable)', true)
      await until(async () => Boolean(await (ctx.canvasGuestEval(`document.getElementById('draft')`) as Promise<unknown>)), 15000)
      await ctx.canvasGuestEval(`document.getElementById('draft').value = 'poo265-guest-state'`) as Promise<unknown>
      await until(async () => (await (ctx.canvasGuestEval(`document.getElementById('draft').value`) as Promise<string>)) === 'poo265-guest-state', 10000)
      ctx.check('guest accepted state before the switch', true)

      // ── 4. ⋯ 菜单（POO-341 四项）→「保存到本机」安装流程的 IPC 被调用（不真安装）──
      await hostJs(`(() => {
        const menu = document.querySelector('[data-testid="browser-area-canvas-menu"]')
        if (!menu) return false
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        return true
      })()`)
      // POO-341: the app tab's ⋯ menu has EXACTLY FOUR items — 刷新 / 保存到本机 /
      // 保存到空间 / 回到对话中显示 — asserted BY TEST ID, and NO fifth item beyond
      // them. The host page runs REAL i18n (zh-Hans), so the save-to-device label
      // (「保存到本机」, POO-340) is asserted on the very item that gets clicked.
      await until(async () => {
        const dom = await canvasDom()
        const items = dom.menuItems as boolean[]
        return items.length === 4 && items.every(Boolean)
      }, 10000)
      const menuDom = await canvasDom()
      ctx.check('⋯ menu has exactly the four POO-341 items (by test id)', (menuDom.menuItems as boolean[]).length === 4 && (menuDom.menuItems as boolean[]).every(Boolean), menuDom)
      ctx.check('⋯ menu has NO fifth item beyond the four POO-341 entries', (menuDom.menuExtras as string[]).length === 0, menuDom)
      // integ fix: click + capture in ONE DOM pass — the old post-click query
      // raced the dropdown's close and read null once the menu had unmounted.
      // Click the SAVE-DEVICE item (its click bubbles from the testid span to
      // the SimpleDropdownItem button) and capture its label text.
      const itemText = await untilValue(async () => {
        const captured = await hostJs(`(() => {
          const span = document.querySelector('[data-testid="browser-area-canvas-menu-save-device"]')
          if (!span) return null
          const item = span.closest('[data-simple-dropdown-item="true"]') || span
          const label = String(item.textContent || '').trim()
          item.click()
          return label || null
        })()`) as string | null
        return typeof captured === 'string' && captured.length > 0 ? captured : null
      }, 10000)
      await until(() => ctx.canvasPinCalls().length > 0, 10000)
      const pins = await ctx.canvasPinCalls()
      const pinApp = pins[0]!.app as Record<string, unknown>
      ctx.check('save-device menu item is 「保存到本机」 and reached the AUDIT leg (browserArea.pinCanvasTab)', pins.length === 1 && pinApp.appId === 'poo265-canvas' && itemText.includes('保存到本机'), { pins, itemText })
      await until(async () => {
        const calls = await hostJs('window.__harness.pinCalls()') as Array<Record<string, unknown>>
        return calls.some(c => c.leg === 'installApp' && c.appId === 'poo265-canvas')
      }, 10000)
      const rendererPins = await hostJs('window.__harness.pinCalls()') as Array<Record<string, unknown>>
      ctx.check('pin INSTALL leg reached (GenUiAppPinBridge installApp/openApp)', rendererPins.some(c => c.leg === 'installApp') && rendererPins.some(c => c.leg === 'openApp'), { rendererPins })

      // ── 5. 切到网页标签页再切回：guest 状态保留 ──
      // 先有一个网页标签页可切（对话链接路径 = App.tsx 分流同形）。
      const fixtureBase = await hostJs('window.__poo265FixtureBase') as string
      await hostJs(`window.__harness.openLink(${JSON.stringify(`${fixtureBase}/links.html`)})`)
      await until(async () => {
        const s = await state()
        return (s.tabs as Array<Record<string, unknown>>).some(t => t.kind === 'web')
      }, 15000)
      await hostJs(`(() => {
        const tab = [...document.querySelectorAll('[role="tab"]')].find(el => el.getAttribute('aria-selected') !== 'true' && !el.getAttribute('data-testid')?.includes('canvas'))
        if (!tab) return false
        tab.click()
        return true
      })()`)
      await until(async () => {
        const dom = await canvasDom()
        return dom.slot === false && dom.carrier === false
      }, 15000)
      ctx.check('switching away unmounts the canvas slot (carrier unmounted, not destroyed)', true)
      await hostJs(`(() => {
        const tab = [...document.querySelectorAll('[role="tab"]')].find(el => el.getAttribute('data-testid')?.includes('canvas'))
        if (!tab) return false
        tab.click()
        return true
      })()`)
      await until(async () => {
        const dom = await canvasDom()
        return Boolean(dom.slot) && Boolean(dom.carrier)
      }, 15000)
      const draftBack = await (ctx.canvasGuestEval(`document.getElementById('draft').value`) as Promise<string>)
      ctx.check('guest state preserved across tab switches', draftBack === 'poo265-guest-state', { draftBack })

      // 截图（宿主）——证据。
      await ctx.capture('BROWSER-09-canvas-tab', 'host')
      await delay(150)
    } finally {
      // 场景自洁：closeCanvas 走生产 closeTab 路径（fixture 会话不处理 → 无确认框）。
      await hostJs('window.__harness.closeCanvas()').catch(() => {})
      await until(async () => {
        const s = await state()
        return !(s.tabs as Array<Record<string, unknown>>).some(t => t.kind === 'canvas')
      }, 10000).catch(() => {})
    }
  },
}
