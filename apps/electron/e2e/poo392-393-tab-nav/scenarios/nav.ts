/**
 * POO-392 (NAV) scenarios — the settings singleton tab, the toggle/keyboard
 * ownership, the deep links, the committed-space navigator and the ClientPage
 * route stack. Every drive goes through the production entries (account menu,
 * registry chords, native-menu stub channels, deep-link channel, strip
 * clicks); assertions read the production tab model + DOM faces.
 */
import type { Scenario } from './types'
import {
  HOME_TAB_ID,
  PROJECT_ID,
  PROJECT_NAME,
  PROJECT_TAB_ID,
  SETTINGS_TAB_ID,
  activeTabId,
  activateHome,
  activateTab,
  clickSettingsRow,
  clientPageProbe,
  closeTab,
  dismissMenus,
  domClick,
  domCount,
  domExists,
  ensureProjectTab,
  menuItems,
  menuOpen,
  openTabs,
  openTabRawIdsBridge,
  pressChord,
  pressEscape,
  rightPaneProbe,
  settingsProbe,
  stripTabs,
} from './helpers'

const NAV_01: Scenario = {
  id: 'NAV-01',
  title: '账号菜单「设置」→设置页签激活，原页签保持打开（open intent 恒落设置）',
  unit: 'POO-392 U1/U2',
  covers: 'NAV-01',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('基线：设置页签未开', !(await settingsProbe(ctx)).tabOpen, await openTabRawIdsBridge(ctx))
    ctx.check('基线：当前在项目页签', (await activeTabId(ctx)) === PROJECT_TAB_ID, null)

    // The account menu's 设置 entry rides appShell.onOpenSettings — the App
    // wiring this host page mirrors: openGlobalSettings('app'), open intent.
    await domClick(ctx, '[data-testid="topbar-account"]')
    await ctx.until(async () => menuOpen(ctx))
    ctx.check('账号菜单可开（含设置项）', (await menuItems(ctx)).some(i => i.testid === 'topbar-account-settings'), await menuItems(ctx))
    await domClick(ctx, '[data-testid="topbar-account-settings"]')
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    const probe = await settingsProbe(ctx)
    ctx.check('设置页签已激活', probe.tabOpen && probe.active && probe.surface, probe)
    ctx.check('落在默认分类「应用」', probe.subpage === 'app', probe)
    const tabs = await openTabs(ctx)
    ctx.check('原页签未变：项目页签仍开着', tabs.some(t => t.id === PROJECT_TAB_ID && t.type === 'project'), tabs)
    ctx.check('toggle 记忆指向项目页签', probe.lastNonSettings === PROJECT_TAB_ID, probe)
    await ctx.capture('NAV-01-settings-via-account-menu')
    // 收尾卫生：菜单在选项后应已关闭；Escape + 层外 pointerdown 双保险。
    await pressEscape(ctx)
    await dismissMenus(ctx)
    ctx.check('账号菜单已关（选设置项后）', !await menuOpen(ctx), await menuItems(ctx))
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

const NAV_02: Scenario = {
  id: 'NAV-02',
  title: '⌘, toggle：开→回上一非设置页签→再按回设置且分类保留',
  unit: 'POO-392 U2/U3',
  covers: 'NAV-02',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    await ctx.js<boolean>('window.__harness.reset()')

    ctx.check('⌘, 开（项目页签上）', await pressChord(ctx, { key: ',', meta: true }), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    let probe = await settingsProbe(ctx)
    ctx.check('设置页签激活（默认分类）', probe.active && probe.subpage === 'app', probe)

    // 用户改分类到「外观」。
    ctx.check('切到外观分类', await clickSettingsRow(ctx, 'appearance'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).subpage === 'appearance')

    ctx.check('⌘, 再按（回上一非设置页签）', await pressChord(ctx, { key: ',', meta: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
    probe = await settingsProbe(ctx)
    ctx.check('回到项目页签；设置页签仍开着', probe.tabOpen && !probe.active, probe)
    ctx.check('toggle 记忆 = 项目页签', probe.lastNonSettings === PROJECT_TAB_ID, probe)

    ctx.check('⌘, 三按（回设置）', await pressChord(ctx, { key: ',', meta: true }), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    probe = await settingsProbe(ctx)
    ctx.check('分类保留（外观）', probe.active && probe.subpage === 'appearance', probe)
    await ctx.capture('NAV-02-toggle-back-appearance')
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

const NAV_03: Scenario = {
  id: 'NAV-03',
  title: '原生菜单路径：menu:openSettings RPC→toggle；KEYBOARD_SHORTCUTS→shortcuts 分类',
  unit: 'POO-392 U2',
  covers: 'NAV-03',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    // The App-level subscription (mirrored by this host page) receives the
    // native-menu broadcasts through the preload's stub channels; the
    // orchestrator emits them exactly like Main's menu clicks would.
    ctx.emit('stub:onMenuOpenSettings')
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    ctx.check('菜单「设置」→设置页签开（toggle 第一段）', (await settingsProbe(ctx)).tabOpen, await settingsProbe(ctx))

    ctx.emit('stub:onMenuOpenSettings')
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
    ctx.check('菜单「设置」再点→回到上一页签（toggle 语义）', (await activeTabId(ctx)) === PROJECT_TAB_ID && (await settingsProbe(ctx)).tabOpen, await settingsProbe(ctx))

    ctx.emit('stub:onMenuKeyboardShortcuts')
    await ctx.until(async () => (await settingsProbe(ctx)).subpage === 'shortcuts')
    const probe = await settingsProbe(ctx)
    ctx.check('KEYBOARD_SHORTCUTS→设置页签激活且落在「快捷键」分类', probe.active && probe.subpage === 'shortcuts', probe)
    await ctx.capture('NAV-03-menu-shortcuts')
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

const NAV_04: Scenario = {
  id: 'NAV-04',
  title: '深链 poloai://settings/appearance → 外观分类；未知子页→个人信息',
  unit: 'POO-392 U2',
  covers: 'NAV-04',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.emit('stub:onDeepLinkNavigate', { view: 'settings/appearance' })
    await ctx.until(async () => (await settingsProbe(ctx)).subpage === 'appearance')
    let probe = await settingsProbe(ctx)
    ctx.check('深链 appearance→设置页签激活且落「外观」', probe.active && probe.subpage === 'appearance', probe)
    ctx.check('深链不激活助手页签（已提交空间）', (await activeTabId(ctx)) === SETTINGS_TAB_ID, null)

    ctx.emit('stub:onDeepLinkNavigate', { view: 'settings/not-a-real-subpage' })
    await ctx.until(async () => (await settingsProbe(ctx)).subpage === 'profile')
    probe = await settingsProbe(ctx)
    ctx.check('未知子页→个人信息（fail-closed 默认分类）', probe.active && probe.subpage === 'profile', probe)
    await ctx.capture('NAV-04-deeplink-unknown-default')
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

const NAV_06: Scenario = {
  id: 'NAV-06',
  title: '切走再切回分类保留；点当前设置页签→回默认分类',
  unit: 'POO-392 U2/U3',
  covers: 'NAV-06',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('开设置页签（open intent）', await ctx.js<boolean>('window.__harness.openGlobalSettings(null, "open")'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    ctx.check('选「外观」', await clickSettingsRow(ctx, 'appearance'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).subpage === 'appearance')

    ctx.check('切走（首页）', await activateHome(ctx), null)
    await ctx.until(async () => (await activeTabId(ctx)) === HOME_TAB_ID)
    ctx.check('设置页签仍开着', (await settingsProbe(ctx)).tabOpen, await settingsProbe(ctx))

    ctx.check('切回设置页签', await activateTab(ctx, SETTINGS_TAB_ID), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    let probe = await settingsProbe(ctx)
    ctx.check('分类保留（外观）', probe.active && probe.subpage === 'appearance', probe)

    // 点当前设置页签（strip onClick → reactivateTab）→ 默认分类。
    ctx.check('点当前设置页签', await domClick(ctx, '[data-tab-id="settings"]'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).subpage === 'app')
    probe = await settingsProbe(ctx)
    ctx.check('回默认分类（应用）；页签仍激活', probe.active && probe.subpage === 'app', probe)
    await ctx.capture('NAV-06-reactivate-default-category')
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

const NAV_07: Scenario = {
  id: 'NAV-07',
  title: '设置页签 × 与 ⌘W 关闭（重启不恢复的后半由真机走查覆盖）',
  unit: 'POO-392 U2/U4',
  covers: 'NAV-07',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('开设置页签', await ctx.js<boolean>('window.__harness.openGlobalSettings(null, "open")'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)

    // 页签条 ×（tab div 内唯一的 button 是关闭钮）。
    ctx.check('点设置页签 ×', await domClick(ctx, '[data-tab-id="settings"] button'), null)
    await ctx.until(async () => !(await settingsProbe(ctx)).tabOpen)
    let probe = await settingsProbe(ctx)
    const raw = await openTabRawIdsBridge(ctx)
    ctx.check('页签已关（strip + 页签模型都无）', !probe.tabOpen && !raw.includes(SETTINGS_TAB_ID), { probe, raw })
    ctx.check('关闭后落回可见邻位（项目页签）', (await activeTabId(ctx)) === PROJECT_TAB_ID, null)

    ctx.check('重开设置页签', await ctx.js<boolean>('window.__harness.openGlobalSettings(null, "open")'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    ctx.check('⌘W 关设置页签', await pressChord(ctx, { key: 'w', meta: true }), null)
    await ctx.until(async () => !(await settingsProbe(ctx)).tabOpen)
    probe = await settingsProbe(ctx)
    ctx.check('⌘W 后设置页签已关', !probe.tabOpen, probe)
    await ctx.capture('NAV-07-settings-closed')
    // 重启不恢复（restoreTabs 丢设置页签 + 持久化写过滤）由真机走查覆盖：
    // harness 无重启周期；单测/持久化过滤已在生产代码内固化。
  },
}

const NAV_08: Scenario = {
  id: 'NAV-08',
  title: '已提交空间设置导航列无助手类行/交接行（fixture 企业空间形态，按现状断言）',
  unit: 'POO-392 U2 / POO-205 C4',
  covers: 'NAV-08',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('开设置页签', await ctx.js<boolean>('window.__harness.openGlobalSettings(null, "open")'), null)
    await ctx.until(async () => domExists(ctx, '[data-testid="settings-tab-surface"]'))

    const assistantRows = await domCount(ctx, '[data-testid="settings-item-assistant-shortcut"]')
    ctx.check('无跨域交接行（assistant-shortcut 在已提交空间不渲染）', assistantRows === 0, { count: assistantRows })
    const assistantScopeRows = await ctx.js<number>(`['input','tools','workspace','permissions','labels','messaging','preferences'].map(id => document.querySelector('[data-testid="settings-item-' + id + '"]')).filter(Boolean).length`)
    ctx.check('无助手域分类行', assistantScopeRows === 0, { count: assistantScopeRows })
    const poloRows = await ctx.js<Array<string>>(`['profile','app','appearance','shortcuts','about'].map(id => document.querySelector('[data-testid="settings-item-' + id + '"]')?.getAttribute('data-testid') ?? null).filter(Boolean)`)
    ctx.check('Polo 域分类行在列（个人信息/通用/外观/快捷键/关于与帮助）', ['profile', 'app', 'appearance', 'shortcuts', 'about'].every(id => poloRows.includes(`settings-item-${id}`)), poloRows)
    // 现状行为：助手域分类点击在已提交空间是防御性 no-op（设置页签保持，
    // 分类不变）——用「应用」行验证一次正常选择路径仍在。
    ctx.check('点「外观」正常换分类', await clickSettingsRow(ctx, 'appearance'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).subpage === 'appearance')
    await ctx.capture('NAV-08-committed-navigator')
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

const NAV_09: Scenario = {
  id: 'NAV-09',
  title: '圈子详情点「首页」回根（ClientPage 栈截断）；⌘[ 退层（fixture circles 页形态）',
  unit: 'POO-392 U3 / POO-70 N1',
  covers: 'NAV-09',
  status: 'implemented',
  async run(ctx) {
    ctx.check('回首页（首页页签激活）', await activateHome(ctx), null)
    await ctx.until(async () => (await activeTabId(ctx)) === HOME_TAB_ID)
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'home')
    ctx.check('ClientHomeRouter 挂载（home 面）', await domExists(ctx, '[data-testid="client-home-router"]'), null)

    ctx.check('进圈子列表路由', await ctx.js<boolean>('window.__harness.clientPageNavigate({ kind: "circles" })'), null)
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'circles')
    ctx.check('进圈子详情路由', await ctx.js<boolean>('window.__harness.clientPageNavigate({ kind: "circle-detail", circleId: "c-fixture-1", section: "content" })'), null)
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'circle-detail')
    let cp = await clientPageProbe(ctx)
    ctx.check('详情路由在栈顶且可退（栈深>1）', cp.route?.kind === 'circle-detail' && cp.canGoBack, cp)

    // 首页页签已激活 → strip 点击 = reactivateTab → ClientPage 栈截断回根。
    ctx.check('点「首页」', await domClick(ctx, '[data-testid="topbar-home-tab"]'), null)
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'home')
    cp = await clientPageProbe(ctx)
    ctx.check('回根：路由 home 且栈截断（canGoBack=false）', cp.route?.kind === 'home' && !cp.canGoBack, cp)
    await ctx.capture('NAV-09-home-truncated-stack')

    // ⌘[ 退层：nav.goBack 在首页页签走 clientPage.back()。
    ctx.check('再进详情', await ctx.js<boolean>('window.__harness.clientPageNavigate({ kind: "circles" })'), null)
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'circles')
    await ctx.js<boolean>('window.__harness.clientPageNavigate({ kind: "circle-detail", circleId: "c-fixture-1", section: "content" })')
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'circle-detail')
    ctx.check('⌘[ 退层（detail→circles）', await pressChord(ctx, { key: '[', meta: true }), null)
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'circles')
    cp = await clientPageProbe(ctx)
    ctx.check('退一层到列表（仍可退）', cp.route?.kind === 'circles' && cp.canGoBack, cp)
    ctx.check('⌘[ 再退回根', await pressChord(ctx, { key: '[', meta: true }), null)
    await ctx.until(async () => (await clientPageProbe(ctx)).route?.kind === 'home')
    ctx.check('退层回根', !(await clientPageProbe(ctx)).canGoBack, await clientPageProbe(ctx))
  },
}

const NAV_10: Scenario = {
  id: 'NAV-10',
  title: '⌘1/⌘2/⌘3 与 ⌘⇧[ ] 环（设置页签在环里）',
  unit: 'POO-392 U3/U4',
  covers: 'NAV-10',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('开设置页签（入环）', await ctx.js<boolean>('window.__harness.openGlobalSettings(null, "open")'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    const strip = await stripTabs(ctx)
    ctx.check('环基线：[项目, 设置] 可见序', strip.map(t => t.id).join(',') === `${PROJECT_TAB_ID},${SETTINGS_TAB_ID}`, strip)

    ctx.check('⌘1→首页', await pressChord(ctx, { key: '1', meta: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === HOME_TAB_ID)
    ctx.check('⌘2→项目页签', await pressChord(ctx, { key: '2', meta: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
    ctx.check('⌘3→设置页签（在环里）', await pressChord(ctx, { key: '3', meta: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === SETTINGS_TAB_ID)

    ctx.check('⌘⇧] 设置→首页（环回绕）', await pressChord(ctx, { key: ']', meta: true, shift: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === HOME_TAB_ID)
    ctx.check('⌘⇧] 首页→项目', await pressChord(ctx, { key: ']', meta: true, shift: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
    ctx.check('⌘⇧] 项目→设置', await pressChord(ctx, { key: ']', meta: true, shift: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === SETTINGS_TAB_ID)
    await ctx.capture('NAV-10-cycle-on-settings')

    ctx.check('⌘⇧[ 设置→项目（反向）', await pressChord(ctx, { key: '[', meta: true, shift: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
    ctx.check('⌘⇧[ 项目→首页', await pressChord(ctx, { key: '[', meta: true, shift: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === HOME_TAB_ID)
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

const NAV_11: Scenario = {
  id: 'NAV-11',
  title: '⌘W 关当前项目页签→回首页；home 时 ⌘W 无操作',
  unit: 'POO-392 U4',
  covers: 'NAV-11',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('⌘W 关活动项目页签', await pressChord(ctx, { key: 'w', meta: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === HOME_TAB_ID)
    const tabs = await openTabs(ctx)
    const raw = await openTabRawIdsBridge(ctx)
    ctx.check('项目页签已关', !tabs.some(t => t.id === PROJECT_TAB_ID) && !raw.includes(PROJECT_TAB_ID), { tabs, raw })
    ctx.check('活动页签关闭回首页', (await activeTabId(ctx)) === HOME_TAB_ID, null)
    await ctx.capture('NAV-11-close-active-project-home')

    // home 时 ⌘W 无操作：closeTabAtom 对 home 是幂等 no-op。
    const before = await openTabRawIdsBridge(ctx)
    ctx.check('home 上按 ⌘W（无操作）', await pressChord(ctx, { key: 'w', meta: true }), null)
    await new Promise(r => setTimeout(r, 300))
    const after = await openTabRawIdsBridge(ctx)
    ctx.check('页签模型不变；仍在首页', JSON.stringify(before) === JSON.stringify(after) && (await activeTabId(ctx)) === HOME_TAB_ID, { before, after })

    // 恢复项目页签（后续场景基线）。
    await ctx.js<boolean>(`window.__harness.openProjectTab({ projectId: ${JSON.stringify(PROJECT_ID)}, name: ${JSON.stringify(PROJECT_NAME)} })`)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
  },
}

const NAV_12: Scenario = {
  id: 'NAV-12',
  title: '⌘T = 新建对话（app.newChat → action/new-session 路由派发；已提交空间不浮出助手）',
  unit: 'POO-392 U4',
  covers: 'NAV-12',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    await waitConversationBridge(ctx)
    await ctx.js<boolean>('window.__harness.reset()')
    ctx.check('⌘T', await pressChord(ctx, { key: 't', meta: true }), null)
    await ctx.until(async () => (await ctx.js<Array<{ route: string }>>('window.__harness.navigateLog()')).some(e => e.route.startsWith('action/new-session')))
    const log = await ctx.js<Array<{ route: string }>>('window.__harness.navigateLog()')
    ctx.check('action/new-session 路由已派发（⌘T 与 ⌘N 同一入口）', log.some(e => e.route.startsWith('action/new-session')), log)
    ctx.check('仍在项目页签（已提交空间不浮出助手）', (await activeTabId(ctx)) === PROJECT_TAB_ID, null)
    // 已提交空间的生产行为（NavigationContext C4/R3）：action/new-session 不建
    // 空会话，落项目空态/项目会话——落地是 NavigationContext 的分支行为，
    // 本卡口径只断言路由派发与页签不跳；落地细节记为观察。
    ctx.recordObservation('已提交空间 action/new-session 落项目空态（NavigationContext routeEnterpriseNewSession 分支），不创建空会话', { log, conversationVisible: await domExists(ctx, '[data-testid="chat-input"]') })
    await ctx.capture('NAV-12-new-chat')
  },
}

/** 等对话工作台就绪（chat 输入区出现）。 */
async function waitConversationBridge(ctx: Parameters<Scenario['run']>[0]): Promise<void> {
  await ctx.until(async () => ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="chat-input"]'))`))
}

const NAV_13: Scenario = {
  id: 'NAV-13',
  title: '⌃1/⌃2/⌃3 聚焦（registry 动作触发）；⌘1 不再触发聚焦',
  unit: 'POO-392 U4',
  covers: 'NAV-13',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('⌃3→聚焦对话区', await pressChord(ctx, { key: '3', ctrl: true }), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.focusZone()')) === 'chat')
    let zone = await ctx.js<string>('window.__harness.focusZone()')
    ctx.check('焦点区=chat', zone === 'chat', { zone })

    ctx.check('⌘1（数字归页签条）', await pressChord(ctx, { key: '1', meta: true }), null)
    await ctx.until(async () => (await activeTabId(ctx)) === HOME_TAB_ID)
    zone = await ctx.js<string>('window.__harness.focusZone()')
    ctx.check('⌘1 不触发聚焦（焦点区仍=chat）', zone === 'chat', { zone })
    ctx.recordObservation('⌘1 同时激活首页页签（TabShell 数字分支的生产现状）', { zone, activeTab: await activeTabId(ctx) })

    ctx.check('⌃2→聚焦导航区', await pressChord(ctx, { key: '2', ctrl: true }), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.focusZone()')) === 'navigator')
    zone = await ctx.js<string>('window.__harness.focusZone()')
    ctx.check('焦点区=navigator', zone === 'navigator', { zone })

    ctx.check('⌃1→聚焦侧栏', await pressChord(ctx, { key: '1', ctrl: true }), null)
    await ctx.until(async () => (await ctx.js<string>('window.__harness.focusZone()')) === 'sidebar')
    zone = await ctx.js<string>('window.__harness.focusZone()')
    ctx.check('焦点区=sidebar', zone === 'sidebar', { zone })
    ctx.recordObservation('⌃1 的 TabShell 数字分支（生产现状）同帧把页签切到首页', { zone, activeTab: await activeTabId(ctx) })
    await ctx.capture('NAV-13-zone-sidebar')
  },
}

const NAV_14: Scenario = {
  id: 'NAV-14',
  title: '设置页签活动时右栏挂起收起（source B）；切回恢复',
  unit: 'POO-392 U2 / POO-368 U2',
  covers: 'NAV-14',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    const base = await rightPaneProbe(ctx)
    ctx.check('基线：polo/project 面右栏不挂起', !base.suspended && !base.folded && !base.surfaceHiddenSource, base)

    ctx.check('开设置页签', await ctx.js<boolean>('window.__harness.openGlobalSettings(null, "open")'), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    await ctx.until(async () => (await rightPaneProbe(ctx)).suspended)
    const during = await rightPaneProbe(ctx)
    ctx.check('设置页签活动：surface-hidden 挂起源置位', during.surfaceHiddenSource, during)
    ctx.check('挂起汇总置位且面板折叠', during.suspended && during.folded, during)
    ctx.check('DOM 面：pane 无展开原生残留（无区实例=卸载或折叠）', !during.panePresent || (during.paneWidth <= 1 && during.paneVisibility === 'hidden'), during)
    await ctx.capture('NAV-14-settings-pane-folded')

    ctx.check('切回项目页签', await activateTab(ctx, PROJECT_TAB_ID), null)
    await ctx.until(async () => !(await rightPaneProbe(ctx)).suspended)
    const resumed = await rightPaneProbe(ctx)
    ctx.check('切回恢复：挂起源与汇总清零', !resumed.suspended && !resumed.folded && !resumed.surfaceHiddenSource, resumed)
    await closeTab(ctx, SETTINGS_TAB_ID)
  },
}

/** NAV 场景注册顺序（与卡片验收号对齐；NAV-05 不在本卡派发范围）。 */
export const navScenarios: Scenario[] = [
  NAV_01,
  NAV_02,
  NAV_03,
  NAV_04,
  NAV_06,
  NAV_07,
  NAV_08,
  NAV_09,
  NAV_10,
  NAV_11,
  NAV_12,
  NAV_13,
  NAV_14,
]
