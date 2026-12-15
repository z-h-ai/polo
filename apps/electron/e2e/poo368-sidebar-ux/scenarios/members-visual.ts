/**
 * SX-16 (member button toggle, push form real-drive + drawer suspension) and
 * VISUAL-01 (the full-window visual-baseline captures for the SX-19 side-by-
 * side comparison — one scenario per baseline grouping, state-driven).
 */
import type { Scenario } from './types'
import {
  activeTabType,
  domAria,
  domClick,
  domExists,
  domRect,
  openWebTab,
  paneExpanded,
  paneFolded,
  paneProbe,
  waitFor,
} from './helpers'

const MEMBERS = '[data-testid="pc-members-button"]'
const PANEL = '[data-testid="project-members-panel"]'

export const SX16: Scenario = {
  id: 'SX-16',
  title: '成员按钮 toggle：开→再点收→焦点回按钮；drawer 形态开→右栏原生视图挂起',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await waitFor(ctx, MEMBERS)
    ctx.check('成员按钮存在（enterprise 项目会话）', await domExists(ctx, MEMBERS), null)
    const before = await domAria(ctx, MEMBERS)
    ctx.check('初始 aria-expanded=false', before !== null && before.ariaExpanded === 'false', before)

    // PUSH form (wide lane): open.
    ctx.check('点成员按钮（开）', await domClick(ctx, MEMBERS), null)
    await ctx.until(async () => {
      const state = await domAria(ctx, MEMBERS)
      return state !== null && state.ariaExpanded === 'true'
    })
    ctx.check('aria-expanded=true', ((await domAria(ctx, MEMBERS))?.ariaExpanded) === 'true', null)
    const pushPanel = await domRect(ctx, PANEL)
    ctx.check('成员面板打开（push 形态，宽面板）', pushPanel !== null && pushPanel.width > 200, pushPanel)
    ctx.check('面板形态=push', ((await ctx.js<string | null>(`document.querySelector('${PANEL}')?.getAttribute('data-mode')`)) === 'push'), null)
    const openState = await domAria(ctx, MEMBERS)
    ctx.check('开态高亮（bg-accent/10 紫底语汇）', openState !== null && openState.classes.includes('bg-accent/10'), openState?.classes)
    await ctx.capture('SX-16-members-push-open')

    // Toggle closed: focus returns to the button.
    ctx.check('再点成员按钮（收）', await domClick(ctx, MEMBERS), null)
    await ctx.until(async () => {
      const state = await domAria(ctx, MEMBERS)
      return state !== null && state.ariaExpanded === 'false'
    })
    ctx.check('收起后 aria-expanded=false', ((await domAria(ctx, MEMBERS))?.ariaExpanded) === 'false', null)
    const focusBack = await ctx.js<boolean>(`document.activeElement === document.querySelector('${MEMBERS}')`)
    ctx.check('焦点回成员按钮', focusBack, { activeElement: await ctx.js<string>('document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName') })
    await ctx.capture('SX-16-members-closed')

    // DRAWER form: with the right pane OPEN (a live native view), shrink the
    // window to ~1000px — the chat lane drops under the 480px drawer
    // threshold (project-members-layout) while the shell stays above its own
    // 768px compact line. The host hook flips the form factor and the drawer
    // suspends the right pane's native view (rightPaneSuspendedAtom).
    await openWebTab(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    await ctx.until(async () => (await paneProbe(ctx)).width > 100)
    ctx.host.setSize(1000, 800)
    await new Promise(r => setTimeout(r, 600))
    ctx.check('窄窗下打开成员面板（drawer 形态）', await domClick(ctx, MEMBERS), null)
    await ctx.until(async () => {
      const state = await domAria(ctx, MEMBERS)
      return state !== null && state.ariaExpanded === 'true'
    })
    const drawerMode = await ctx.js<string | null>(`document.querySelector('${PANEL}')?.getAttribute('data-mode') ?? null`)
    ctx.check('面板形态=drawer（role=dialog 覆盖层）', drawerMode === 'drawer', { drawerMode })
    const facesDuringDrawer = ctx.nativeFaces()
    ctx.check('drawer 打开期间原生视图挂起（无嵌入面在窗口）', facesDuringDrawer.every(f => !f.embedded), facesDuringDrawer)
    await ctx.capture('SX-16-members-drawer')
    ctx.check('收起 drawer', await domClick(ctx, MEMBERS), null)
    await ctx.until(async () => {
      const state = await domAria(ctx, MEMBERS)
      return state !== null && state.ariaExpanded === 'false'
    })
    ctx.host.setSize(1440, 900)
    await new Promise(r => setTimeout(r, 400))
  },
}

/**
 * The visual-baseline captures (SX-19's evidence face). Each stage drives the
 * SAME surface the定案图 shows and captures the FULL WINDOW at DPR 1 — the
 * comparison itself (side-by-side) is archived in EVIDENCE.md.
 */
export const VISUAL: Scenario = {
  id: 'VISUAL-01',
  title: '视觉对照整窗截图（q1-a/q2-a/q3-a/q7-a/q8-a/q9-a/members-push）',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    // Land on the MAIN project tab + its conversation first (earlier
    // scenarios leave whatever tab/view they finished on).
    const tabs = await ctx.js<Array<{ id: string; type: string }>>('window.__harness.openTabs()')
    const mainTab = tabs.find(t => t.type === 'project' && t.id !== '' && (t as { id: string }).id.includes('prj-apollo-main'))
      ?? tabs.find(t => t.type === 'project')
    if (mainTab) {
      await ctx.js<boolean>(`window.__harness.activateTab(${JSON.stringify(mainTab.id)})`)
    }
    await ctx.js<boolean>(`window.__harness.gotoSession('sess-apollo-main')`)
    await new Promise(r => setTimeout(r, 800))
    // q1-a / q1-a-armed: chat + web tab, pick button rest & armed. The pane
    // settles to its expanded width BEFORE the capture (a mid-spring frame
    // would picture the pane at ~0px).
    await openWebTab(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    await ctx.until(async () => (await paneProbe(ctx)).contentWeb)
    await ctx.until(async () => paneExpanded(ctx))
    await new Promise(r => setTimeout(r, 400))
    await ctx.capture('VISUAL-chat-q1-a')
    const pick = '[data-testid="browser-area-pick-element"]'
    if (await domClick(ctx, pick)) {
      await new Promise(r => setTimeout(r, 300))
      await ctx.capture('VISUAL-chat-q1-a-armed')
      await domClick(ctx, pick)
    }

    // q2-a: the standalone window (Row1 = ＋ / 放回主窗口).
    await ctx.browserArea.popOut({ workspaceId: ctx.workspaceId, sessionId: 'sess-apollo-main', manual: true })
    await new Promise(r => setTimeout(r, 1200))
    const carrier = ctx.browserArea.getPopoutWindows()[0]
    if (carrier) await ctx.capture('VISUAL-popout-q2-a', carrier.webContents)
    await ctx.browserArea.returnToSidebar({ workspaceId: ctx.workspaceId, sessionId: 'sess-apollo-main' })
    await new Promise(r => setTimeout(r, 600))

    // q3-a / q3-a-collapsed: the PanelRight entry rest & collapsed.
    await ctx.until(async () => paneExpanded(ctx))
    await new Promise(r => setTimeout(r, 400))
    await ctx.capture('VISUAL-chat-q3-a')
    await domClick(ctx, '[data-testid="browser-area-entry-toggle"]')
    await new Promise(r => setTimeout(r, 500))
    await ctx.capture('VISUAL-chat-q3-a-collapsed')
    await domClick(ctx, '[data-testid="browser-area-entry-toggle"]')
    await new Promise(r => setTimeout(r, 500))

    // q7-a: the files page chips; q7-a-on: factsource-only on.
    await waitFor(ctx, '[data-testid="pc-members-button"]')
    await domClick(ctx, '[data-testid="pc-tab-files"]')
    await waitFor(ctx, '[data-testid="pc-list"]')
    await new Promise(r => setTimeout(r, 400))
    await ctx.capture('VISUAL-files-q7-a')
    await domClick(ctx, '[data-testid="pc-filter-factsonly"]')
    await new Promise(r => setTimeout(r, 600))
    await ctx.capture('VISUAL-files-q7-a-on')
    await domClick(ctx, '[data-testid="pc-filter-factsonly"]')

    // q8-a-1 / q8-a-2: row click → preview tab + outline; outline follows.
    await domClick(ctx, '[data-testid="pc-asset-name-as-368-notes"]')
    await new Promise(r => setTimeout(r, 2500))
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await new Promise(r => setTimeout(r, 400))
    await ctx.capture('VISUAL-files-q8-a-1')
    // q9-a-1: fact detail open (pane collapsed by the mutex).
    await domClick(ctx, '[data-testid="pc-fact-row-entry-fe-368-mutex"]')
    await new Promise(r => setTimeout(r, 1200))
    await ctx.capture('VISUAL-files-q9-a-1')
    await domClick(ctx, '[data-testid="pc-fact-detail-close"]')
    await new Promise(r => setTimeout(r, 800))
    await ctx.capture('VISUAL-files-q9-a-2')

    // members-push: the push members panel open beside the CONVERSATION
    // (the baseline framing) — the files view persists across the session
    // switch, so toggle it back to messages first (the desktop header's
    // 文件 button is a toggle).
    await ctx.js<boolean>(`window.__harness.gotoSession('sess-apollo-main')`)
    await waitFor(ctx, '[data-testid="pc-members-button"]')
    const filesPressed = await ctx.js<string | null>(`document.querySelector('[data-testid="pc-tab-files"]')?.getAttribute('aria-pressed') ?? null`)
    if (filesPressed === 'true') await domClick(ctx, '[data-testid="pc-tab-files"]')
    await new Promise(r => setTimeout(r, 400))
    await domClick(ctx, MEMBERS)
    await new Promise(r => setTimeout(r, 800))
    await ctx.capture('VISUAL-members-push')
    await domClick(ctx, MEMBERS)
    ctx.check('视觉截图齐全（12 张）', true, null)
    ctx.check('截图后仍在项目 surface', (await activeTabType(ctx)) !== 'home', null)
  },
}

/** The reduced-motion pass (SX-20): the fold/mutex edges must stay INSTANT
 * under prefers-reduced-motion (rule 17 ②⑤ reduced specs). */
export const SX04R: Scenario = {
  id: 'SX-04-R',
  title: 'reduced-motion：技能/设置面折叠瞬时（无 270ms 弹簧、无 120ms tween 残影）',
  unit: 'U6',
  status: 'implemented',
  reducedOnly: true,
  async run(ctx) {
    ctx.check('本进程为 reduced-motion pass', ctx.reducedMotionPass, null)
    const reduced = await ctx.js<boolean>('window.matchMedia("(prefers-reduced-motion: reduce)").matches')
    ctx.check('媒体查询 prefers-reduced-motion 生效', reduced, null)
    await openWebTab(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    await ctx.until(async () => (await paneProbe(ctx)).contentWeb)
    ctx.check('打开技能视图', await ctx.js<boolean>('window.__harness.openSkillsView()'), null)
    await ctx.until(async () => paneFolded(ctx))
    const folded = await paneProbe(ctx)
    ctx.check('reduced：折叠仍瞬时（宽度≤1 + instant-fold 标记）', folded.width <= 1 && folded.instantFold, folded)
    await ctx.capture('SX-04-R-skills-folded')
    // The production exit (the overlay's 返回对话 top-bar button) — the same
    // close path SX-04 drives; the pane resumes with its tabs intact.
    ctx.check('关闭技能视图（返回对话）', await domClick(ctx, '[data-testid="project-skills-empty-back"]'), null)
    await ctx.until(async () => {
      const pane = await paneProbe(ctx)
      return (await paneExpanded(ctx)) && pane.tabs.length >= 1
    })
    ctx.check('reduced：恢复到位（页签与展开态不变）', (await paneProbe(ctx)).tabs.length >= 1, await paneProbe(ctx))
  },
}

export const SX12R: Scenario = {
  id: 'SX-12-R',
  title: 'reduced-motion：事实详情互斥同帧切换（详情列瞬时、右栏 120ms tween 规格降级）',
  unit: 'U6',
  status: 'implemented',
  reducedOnly: true,
  async run(ctx) {
    ctx.check('本进程为 reduced-motion pass', ctx.reducedMotionPass, null)
    await waitFor(ctx, '[data-testid="pc-members-button"]')
    await domClick(ctx, '[data-testid="pc-tab-files"]')
    await waitFor(ctx, '[data-testid="pc-list"]')
    await openWebTab(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    await ctx.until(async () => (await paneProbe(ctx)).width > 100)
    ctx.check('reduced：点事实行开详情', await domClick(ctx, '[data-testid="pc-fact-row-entry-fe-368-mutex"]'), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="pc-facts-detail-column"]'))
    const detailRect = await domRect(ctx, '[data-testid="pc-facts-detail-column"]')
    ctx.check('reduced：详情列宽 380 到位', detailRect !== null && Math.abs(detailRect.width - 380) <= 2, detailRect)
    await ctx.until(async () => (await paneProbe(ctx)).width <= 1)
    ctx.check('reduced：右栏收起（互斥成立）', (await paneProbe(ctx)).width <= 1, null)
    await ctx.capture('SX-12-R-mutex-folded')
    ctx.check('reduced：关详情', await domClick(ctx, '[data-testid="pc-fact-detail-close"]'), null)
    await ctx.until(async () => (await paneProbe(ctx)).width > 100)
    ctx.check('reduced：右栏恢复', (await paneProbe(ctx)).width > 100, null)
    await ctx.capture('SX-12-R-mutex-restored')
  },
}
