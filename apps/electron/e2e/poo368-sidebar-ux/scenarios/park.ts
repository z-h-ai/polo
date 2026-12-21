/**
 * Shell-level scenarios: SX-04 (project sub-view overlays fold the pane
 * instantly), SX-05 (leaving to home parks every native face; returning
 * restores the exact tabs), SX-07/SX-21 (popout survives home; close from a
 * foreign surface lands silently + toast + 「前往」), SX-17 (regression
 * subset: session switch keeps per-session area state; narrow AUTO return is
 * silent).
 */
import type { Scenario, ScenarioContext } from './types'
import {
  SESSION_PLAIN,
  SESSION_PROJECT,
  activateHome,
  activateTab,
  carrierProbe,
  domAria,
  domClick,
  domExists,
  domRect,
  openAppTab,
  openFileTab,
  openTabs,
  openWebTab,
  paneExpanded,
  paneFolded,
  paneProbe,
  popOut,
  toasts,
  waitNativeParked,
  waitFor,
} from './helpers'

/** The project tab (open-or-focus via the production atom) — every scenario
 * here returns to it. */
async function ensureProjectTab(ctx: Parameters<Scenario['run']>[0]): Promise<string> {
  const tabs = await openTabs(ctx)
  const existing = tabs.find(t => t.type === 'project')
  if (existing) return existing.id
  await ctx.js<boolean>(`window.__harness.openProjectTab({ projectId: 'prj-apollo-main', name: 'Apollo 主项目' })`)
  const fresh = await openTabs(ctx)
  const created = fresh.find(t => t.type === 'project')
  if (!created) throw new Error('project tab did not open')
  return created.id
}

async function openWebTabAndPane(ctx: Parameters<Scenario['run']>[0], url: string, diagName?: string) {
  await openWebTab(ctx, url)
  try {
    await ctx.until(async () => (await paneExpanded(ctx)) && (await paneProbe(ctx)).contentWeb)
  } catch (error) {
    if (diagName) {
      await ctx.evidence(diagName, {
        pane: await paneProbe(ctx),
        area: ctx.browserArea.list().find(a => a.sessionId === 'sess-apollo-main') ?? null,
        carrierWindows: ctx.browserArea.getPopoutWindows().length,
        activeTabType: await ctx.js<string>('window.__harness.activeTabType()'),
        error: String(error).slice(0, 120),
      })
    }
    throw error
  }
}

const SKILLS_COPY_KEY = 'projectSkills.title'

export const SX04: Scenario = {
  id: 'SX-04',
  title: '技能视图/设置面右栏瞬时折叠（instant-fold 标记、宽度 0）；切回恢复页签与展开态',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await openWebTabAndPane(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    const before = await paneProbe(ctx)
    ctx.check('右栏展开基线', before.present && before.width > 0 && before.contentWeb, before)

    // Skills view (source C via AppShell's overlay bridge).
    ctx.check('打开技能视图', await ctx.js<boolean>('window.__harness.openSkillsView()'), null)
    await ctx.until(async () => {
      const pane = await paneProbe(ctx)
      return paneFolded(ctx)
    })
    const folded = await paneProbe(ctx)
    ctx.check('技能视图：右栏折叠（宽度≤1 且 hidden）', await paneFolded(ctx), folded)
    ctx.check('恢复帧带 instant-fold 标记（无 270ms 过渡残影）', folded.instantFold, folded)
    const foldRect = await domRect(ctx, '[data-right-sidebar-pane="true"]')
    ctx.check('折叠帧无宽度过渡（transition 无 width 或 duration 0）',
      foldRect !== null && (foldRect.transitionDuration === '0s' || !foldRect.transitionProperty.includes('width')),
      foldRect)
    await ctx.capture('SX-04-skills-folded')

    // Back to the conversation: the overlay's 返回对话 top-bar exit (the
    // same leave-the-view path as the conversation-filter entries).
    ctx.check('关闭技能视图（返回对话）', await domClick(ctx, '[data-testid="project-skills-empty-back"]') || await ctx.js<boolean>('window.__harness.pressEscape()'), null)
    await ctx.until(async () => {
      const pane = await paneProbe(ctx)
      return (await paneExpanded(ctx)) && pane.tabs.length >= 1
    })
    const resumed = await paneProbe(ctx)
    ctx.check('切回对话右栏恢复原页签（web 页签仍在且展开）', (await paneExpanded(ctx)) && resumed.tabs.length >= 1 && resumed.contentWeb, resumed)
    await ctx.capture('SX-04-skills-resumed')

    // The TabShell-level global settings face (账户菜单 / ⌘, entry) — source C
    // via TabShell's own bridge write.
    ctx.check('打开设置面（全局设置 surface）', await ctx.js<boolean>('window.__harness.openGlobalSettings()'), null)
    await ctx.until(async () => {
      const pane = await paneProbe(ctx)
      return pane.present && pane.width <= 1 && pane.visibility === 'hidden'
    })
    const settingsFolded = await paneProbe(ctx)
    ctx.check('设置面：右栏瞬时折叠（宽度≤1 + instant-fold + hidden）', settingsFolded.width <= 1 && settingsFolded.visibility === 'hidden' && settingsFolded.instantFold, settingsFolded)
    await ctx.capture('SX-04-settings-folded')
    ctx.check('关闭设置面（返回钮）', await domClick(ctx, '[data-testid="global-settings-back"]'), null)
    await ctx.until(async () => !(await domExists(ctx, '[data-testid="global-settings-surface"]')))
    await ctx.until(async () => {
      const pane = await paneProbe(ctx)
      return pane.width > 100 && pane.tabs.length >= 1
    })
    ctx.check('设置面关闭后右栏恢复（页签与展开态不变）', (await paneProbe(ctx)).width > 100 && (await paneProbe(ctx)).tabs.length >= 1, await paneProbe(ctx))
  },
}


/**
 * POO-449 (U11): body-level leftover probe — the same allowlist as the
 * renderer's `findLeftoverBodyLayers` (body-layer-audit), inlined as a
 * harness expression so poo368 needs no preload change. A leftover is any
 * element child of <body> that is not the app root, a style/media node, a
 * toast host, the vite error overlay, a declared-persistent layer (drag
 * sash overlay, FAB) or an aria-live region — plus the body-level
 * pointer-events lock Radix modals leave behind.
 */
const BODY_LEFTOVER_JS = `(() => {
  const skip = (el) =>
    el.id === 'root' ||
    ['SCRIPT', 'STYLE', 'LINK', 'TEMPLATE'].includes(el.tagName) ||
    el.tagName === 'VITE-ERROR-OVERLAY' ||
    el.hasAttribute?.('data-sonner-toaster') ||
    el.getAttribute?.('data-body-layer-persistent') != null ||
    (el.tagName === 'SECTION' && el.getAttribute?.('aria-live'))
  const leftovers = [...document.body.children]
    .filter((el) => !skip(el))
    .map((el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + ' ' + String(el.className).slice(0, 80))
  if (document.body.style.pointerEvents === 'none') leftovers.push('BODY_POINTER_EVENTS_NONE')
  return leftovers
})()`

async function assertNoBodyLeftovers(ctx: ScenarioContext, label: string): Promise<void> {
  const leftovers = await ctx.js<string[]>(BODY_LEFTOVER_JS)
  ctx.check(`${label}：首页 body 层零残留（POO-449）`, leftovers.length === 0, leftovers)
}

export const SX05: Scenario = {
  id: 'SX-05',
  title: '网页/文件/应用页签开着返回首页：主窗口右侧零原生残留；回项目恢复离开前页签',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    const projectId = await ensureProjectTab(ctx)

    // ── 1) web tab ──
    await openWebTabAndPane(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    ctx.check('返回首页（web 页签开着）', await activateHome(ctx), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.activeTabType()')) === 'home')
    await waitNativeParked(ctx)
    const webFaces = ctx.nativeFaces()
    ctx.check('web：首页期间无嵌入原生面（park）', webFaces.every(f => !f.embedded), webFaces)
    ctx.check('web：首页右栏 pane 折叠（≤1 宽 hidden）或卸载', await paneFolded(ctx), await paneProbe(ctx))
    await ctx.capture('SX-05-home-no-residue-web')
    await assertNoBodyLeftovers(ctx, 'web')
    ctx.check('回项目', await activateTab(ctx, projectId), null)
    await ctx.until(async () => (await paneExpanded(ctx)) && (await paneProbe(ctx)).contentWeb)
    const webResumed = await paneProbe(ctx)
    ctx.check('web：回项目恢复 web 页签与展开态', webResumed.tabs.length >= 1 && webResumed.contentWeb && webResumed.width > 0, webResumed)

    // ── 2) file tab (project file through the REAL openFile wire) ──
    await openFileTab(ctx, `${ctx.workspace}/fixtures/周会纪要-1212.md`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    ctx.check('返回首页（文件页签开着）', await activateHome(ctx), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.activeTabType()')) === 'home')
    await waitNativeParked(ctx)
    const fileFaces = ctx.nativeFaces()
    ctx.check('文件：首页期间无嵌入原生面（park）', fileFaces.every(f => !f.embedded), fileFaces)
    await ctx.capture('SX-05-home-no-residue-file')
    await assertNoBodyLeftovers(ctx, '文件')
    ctx.check('回项目（文件）', await activateTab(ctx, projectId), null)
    await ctx.until(async () => (await paneExpanded(ctx)) && (await paneProbe(ctx)).contentFile)
    ctx.check('文件：回项目恢复文件页签', (await paneProbe(ctx)).contentFile, await paneProbe(ctx))

    // ── 3) app tab (canvas) ──
    await openAppTab(ctx)
    await ctx.until(async () => (await paneProbe(ctx)).contentCanvas)
    ctx.check('返回首页（应用页签开着）', await activateHome(ctx), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.activeTabType()')) === 'home')
    await waitNativeParked(ctx)
    const appFaces = ctx.nativeFaces()
    ctx.check('应用：首页期间无嵌入原生面（park）', appFaces.every(f => !f.embedded), appFaces)
    await ctx.capture('SX-05-home-no-residue-app')
    await assertNoBodyLeftovers(ctx, '应用')
    ctx.check('回项目（应用）', await activateTab(ctx, projectId), null)
    await ctx.until(async () => (await paneExpanded(ctx)) && (await paneProbe(ctx)).contentCanvas)
    ctx.check('应用：回项目恢复应用页签', (await paneProbe(ctx)).contentCanvas, await paneProbe(ctx))
  },
}

export const SX07: Scenario = {
  id: 'SX-07',
  title: '独立窗口打开时返回首页：独立窗口不动仍显示原页面；首页点窗口红叉静默收回+零残留',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    await openWebTabAndPane(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    // The displayed page truth = the BPM instance's URL (the carrier hosts
    // the SAME native view; there is no <webview> element to read).
    const activeTabUrl = () => {
      const area = ctx.browserArea.list().find(a => a.sessionId === 'sess-apollo-main')
      const activeId = area?.activeTabId
      const inst = ctx.manager.listInstances().find(i => i.id === activeId)
      return inst?.url ?? null
    }
    await ctx.until(async () => {
      const url = activeTabUrl()
      return url !== null && !url.startsWith('about:blank')
    })
    const carrierUrlBefore = activeTabUrl()
    await popOut(ctx)
    await ctx.until(async () => (await carrierProbe(ctx)).row1Buttons.length >= 2)
    await new Promise(r => setTimeout(r, 500))

    ctx.check('返回首页（独立窗口开着）', await activateHome(ctx), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.activeTabType()')) === 'home')
    const carrierDuring = await carrierProbe(ctx)
    ctx.check('独立窗口未动（仍开着）', !carrierDuring.closed && carrierDuring.row1Buttons.length >= 2, carrierDuring)
    const carrierUrlDuring = activeTabUrl()
    ctx.check('独立窗口仍显示原页面（同 webContents 同 URL）', carrierUrlBefore !== null && carrierUrlDuring === carrierUrlBefore, { carrierUrlBefore, carrierUrlDuring })
    await ctx.capture('SX-07-home-carrier-alive')

    // Close the standalone window from the home surface (the red-cross
    // equivalent: the OS window close the traffic light drives).
    const carrier = ctx.browserArea.getPopoutWindows()[0]
    ctx.check('独立窗口句柄存在', Boolean(carrier), null)
    if (carrier) carrier.close()
    await ctx.until(async () => (await carrierProbe(ctx)).closed)
    await waitNativeParked(ctx)
    const faces = ctx.nativeFaces()
    ctx.check('收回后主窗口零原生残留', faces.every(f => !f.embedded), faces)
    // Rule C: the explicit close on a FOREIGN surface is made visible — the
    // result toast fires (the full toast+前往 chain is SX-21).
    await ctx.until(async () => (await toasts(ctx)).some(t => t.text.includes('已收回')), 8000)
    ctx.check('收回结果 toast 出现（规则 C 可见性）', (await toasts(ctx)).some(t => t.text.includes('已收回')), await toasts(ctx))
    await ctx.capture('SX-07-after-close-home')
    // The user's next step: return to the project surface (the scenario must
    // not leave the shell on home — the suspension channel would keep the
    // right pane folded into the next scenario).
    const tabsAfter = await openTabs(ctx)
    const projectTabAfter = tabsAfter.find(t => t.type === 'project')
    if (projectTabAfter) {
      ctx.check('回项目页签（收尾）', await activateTab(ctx, projectTabAfter.id), null)
      await ctx.until(async () => (await ctx.js<string>('window.__harness.activeTabType()')) === 'project')
    }
  },
}

export const SX17: Scenario = {
  id: 'SX-17',
  title: '回归子集：同项目切会话 A→B 右栏状态随会话隔离；窄窗 AUTO 弹出+拉宽收回',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    // Session A (project) has the web tab; session B (SAME project) starts
    // clean — the production-legal switch (the project landing invariant
    // yanks foreign sessions inside a project tab, POO-205 §10).
    await openWebTabAndPane(ctx, ctx.fixtureServer.url('/local-html/index.html'))
    ctx.check('切到同项目会话 B', await ctx.js<boolean>(`window.__harness.gotoSession('sess-apollo-second')`), null)
    await ctx.until(async () => {
      const pane = await paneProbe(ctx)
      // Session B has no area: the pane unmounts entirely (no tabs to keep
      // it alive) — either face proves the isolation.
      return !pane.present || pane.tabs.length === 0
    })
    const plainPane = await paneProbe(ctx)
    ctx.check('会话 B 右栏无页签（会话隔离：面板卸载或空）', !plainPane.present || plainPane.tabs.length === 0, plainPane)

    ctx.check('切回会话 A', await ctx.js<boolean>(`window.__harness.gotoSession(${JSON.stringify(SESSION_PROJECT)})`), null)
    await ctx.until(async () => {
      const pane = await paneProbe(ctx)
      return (await paneExpanded(ctx)) && pane.tabs.length >= 1 && pane.contentWeb
    })
    ctx.check('会话 A 页签恢复', (await paneProbe(ctx)).tabs.length >= 1, await paneProbe(ctx))

    // Narrow AUTO: <768px auto popout (no focus steal), widen returns it.
    ctx.host.setSize(700, 800)
    await ctx.until(async () => (await carrierProbe(ctx)).row1Buttons.length >= 2, 20000)
    const autoCarrier = await carrierProbe(ctx)
    ctx.check('窄窗自动弹出独立窗口', !autoCarrier.closed, autoCarrier)
    await ctx.capture('SX-17-narrow-auto-popout')
    // Switch sessions while narrow: the AUTO return must NOT toast (P1).
    ctx.check('窄窗下切会话', await ctx.js<boolean>(`window.__harness.gotoSession('sess-apollo-second')`), null)
    await ctx.until(async () => (await toasts(ctx)).length === 0, 4000)
    const narrowToasts = await toasts(ctx)
    ctx.check('窄窗 AUTO 切会话不弹「已收回」toast（P1 回归）', narrowToasts.length === 0, narrowToasts)
    ctx.host.setSize(1440, 900)
    await ctx.until(async () => (await carrierProbe(ctx)).closed, 20000)
    ctx.check('拉宽自动收回独立窗口', (await carrierProbe(ctx)).closed, null)
    // Return to session A (the scenario must not leave the shell on the
    // empty session B — later scenarios assume the main conversation).
    ctx.check('切回会话 A（收尾）', await ctx.js<boolean>(`window.__harness.gotoSession(${JSON.stringify(SESSION_PROJECT)})`), null)
    await ctx.until(async () => (await paneExpanded(ctx)) && (await paneProbe(ctx)).tabs.length >= 1)
  },
}

export const SX21: Scenario = {
  id: 'SX-21',
  title: '非归属页收回独立窗口：toast「已收回「项目名」的右侧栏」+「前往」跳回归属项目并展开右栏',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    // The owning project tab must exist so the toast resolves the project
    // name (production: the area conversation's project context).
    const projectId = await ensureProjectTab(ctx)
    await openWebTabAndPane(ctx, ctx.fixtureServer.url('/local-html/index.html'), 'SX-21-open-stall-diag')
    await popOut(ctx)
    await ctx.until(async () => (await carrierProbe(ctx)).row1Buttons.length >= 2)

    // Foreign surface: home. The explicit return (窗口红叉) lands silently.
    ctx.check('回首页', await activateHome(ctx), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.activeTabType()')) === 'home')
    const carrier = ctx.browserArea.getPopoutWindows()[0]
    if (carrier) carrier.close()
    await ctx.until(async () => (await carrierProbe(ctx)).closed)
    await ctx.until(async () => (await toasts(ctx)).some(t => t.text.includes('已收回')), 8000)
    const toastList = await toasts(ctx)
    const returnedToast = toastList.find(t => t.text.includes('已收回'))
    ctx.check('toast 出现「已收回…」', Boolean(returnedToast), toastList)
    ctx.check('toast 带项目名（Apollo 主项目）', Boolean(returnedToast?.text.includes('Apollo 主项目')), returnedToast?.text)
    ctx.check('toast 带「前往」动作', Boolean(returnedToast?.text.includes('前往')), returnedToast?.text)
    await ctx.capture('SX-21-returned-toast')

    // 「前往」: the user's click — activates the owning project tab, selects
    // the conversation, expands the pane.
    ctx.check('点「前往」', await ctx.js<boolean>('window.__harness.clickToastAction()'), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.activeTabType()')) === 'project')
    ctx.check('切到归属项目页签', (await ctx.js<string>('window.__harness.activeTabType()')) === 'project', null)
    await ctx.until(async () => (await paneExpanded(ctx)) && (await paneProbe(ctx)).contentWeb)
    const finalPane = await paneProbe(ctx)
    ctx.check('右栏展开且原页签恢复', finalPane.width > 0 && finalPane.tabs.length >= 1, finalPane)
    ctx.check('仍在打开的项目页签上', (await openTabs(ctx)).some(t => t.id === projectId && t.type === 'project'), null)
    await ctx.capture('SX-21-go-restored')
  },
}
