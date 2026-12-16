/**
 * POO-393 (PTB) scenarios — the project-tab TopBar residency and the unified
 * project-workspace exits (Esc layering, tab reactivation, the settings dirty
 * confirm + saving freeze). Drives are production entries: strip clicks, the
 * project sidebar gear, the registry Esc actions, the pm save wire.
 */
import type { Scenario } from './types'
import {
  PROJECT_ID,
  PROJECT_NAME,
  PROJECT_TAB_ID,
  SESSION_PROCESSING,
  SESSION_PROJECT,
  activeTabId,
  dismissMenus,
  domAria,
  domClick,
  domClickByText,
  domClickVisible,
  domExists,
  domRect,
  ensureProjectTab,
  gotoSession,
  inputValue,
  menuItems,
  menuOpen,
  openTabs,
  pressChord,
  pressEscape,
  settingsProbe,
  setInputValue,
  stripTabs,
  toasts,
  topbarProbe,
  waitFor,
  watchGone,
} from './helpers'

const CHAT_INPUT = '[data-testid="chat-input"]'
const CHAT_INPUT_EDITOR = '[data-testid="chat-input"] [role="textbox"]'
// POO-393 fix2 (PTB-09b): the NO-SESSION landing face (MainContentPanel renders
// ProjectConversationEmptyState) and its own composer editor.
const LANDING_SURFACE = '[data-testid="project-entry-empty"]'
const LANDING_EDITOR = '[data-testid="project-entry-empty"] [role="textbox"]'
const LANDING_BACK_TO_CHAT = '[data-testid="pc-back-to-chat"]'
const FILES_VIEW_BUTTON = '[data-testid="pc-tab-files"]'
const SETTINGS_GEAR = '[data-testid="project-tab-settings"]'
const SETTINGS_DIALOG = '[data-testid="project-tab-settings-dialog"]'
const SETTINGS_NAME = '[data-testid="project-settings-name"]'
const DIRTY_CONFIRM = '[data-testid="project-settings-dirty-confirm"]'

type RunArgs = Parameters<Scenario['run']>[0]

/** Open the files (资料库) content view through the header's production
 * desktop entry (the 文件 icon button) and wait for its active face. */
async function openFilesView(ctx: RunArgs): Promise<void> {
  await domClick(ctx, FILES_VIEW_BUTTON)
  await ctx.until(async () => (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed === 'true')
}

/** The project workbench conversation face: the composer zone visible. */
async function waitConversation(ctx: RunArgs): Promise<void> {
  await waitFor(ctx, CHAT_INPUT)
}

/** Type into a composer's RICH editor (a contentEditable [role=textbox],
 * NOT a textarea): focus + selectAll + insertText — the trusted command path
 * whose input events the RichTextInput state machine consumes. */
async function setDraft(ctx: RunArgs, text: string, editorSelector: string = CHAT_INPUT_EDITOR): Promise<boolean> {
  return ctx.js<boolean>(`(() => {
    const el = document.querySelector(${JSON.stringify(editorSelector)})
    if (!el) return false
    el.focus()
    document.execCommand('selectAll', false, null)
    document.execCommand('insertText', false, ${JSON.stringify(text)})
    return true
  })()`)
}

/** A composer editor's current text (textContent of the rich editor). */
async function getDraft(ctx: RunArgs, editorSelector: string = CHAT_INPUT_EDITOR): Promise<string | null> {
  return ctx.js<string | null>(`document.querySelector(${JSON.stringify(editorSelector)})?.textContent ?? null`)
}

/** 关掉设置页签（如开着）——场景收尾卫生。 */
async function closeSettingsTabIfOpen(ctx: RunArgs): Promise<void> {
  await ctx.js<boolean>(`(() => {
    const tabs = window.__harness.openTabIdsRaw()
    if (tabs.some(t => t.id === 'settings')) { window.__harness.closeTab('settings'); return true }
    return false
  })()`)
}

const PTB_01: Scenario = {
  id: 'PTB-01',
  title: '项目页签 TopBar 常驻：顶栏与条目可见（POO-249 无框工作区退役）',
  unit: 'POO-393 U1',
  covers: 'PTB-01',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    const bar = await topbarProbe(ctx)
    ctx.check('顶栏存在且有高度（常驻，非仅会话面）', bar.present && bar.height > 0 && bar.width > 300, bar)
    ctx.check('顶栏条目可见：首页/通知/账号', bar.homeTab && bar.notifications && bar.account, bar)
    const strip = await stripTabs(ctx)
    ctx.check('项目页签在条上且激活', strip.some(t => t.id === PROJECT_TAB_ID && t.active), strip)
    // 顶栏在项目页签同样铺满窗口顶部（fixed top-0）。
    const rect = await domRect(ctx, '[data-testid="app-topbar"]')
    ctx.check('顶栏贴窗口顶部（x≈0 y≈0）', rect !== null && rect.x <= 2 && rect.y <= 2, rect)
    await ctx.capture('PTB-01-topbar-on-project')
  },
}

const PTB_02: Scenario = {
  id: 'PTB-02',
  title: '项目页签点「首页」回首页且项目页签保留；页签条点回项目',
  unit: 'POO-393 U1/U2',
  covers: 'PTB-02',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('点顶栏「首页」', await domClick(ctx, '[data-testid="topbar-home-tab"]'), null)
    await ctx.until(async () => (await activeTabId(ctx)) === 'home')
    let strip = await stripTabs(ctx)
    ctx.check('回首页激活', (await activeTabId(ctx)) === 'home', null)
    ctx.check('项目页签保留（仍开着、未激活）', strip.some(t => t.id === PROJECT_TAB_ID && !t.active), strip)
    await ctx.capture('PTB-02-home-project-tab-kept')

    ctx.check('页签条点回项目', await domClick(ctx, `[data-tab-id="${PROJECT_TAB_ID}"]`), null)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
    strip = await stripTabs(ctx)
    ctx.check('项目页签重新激活', strip.some(t => t.id === PROJECT_TAB_ID && t.active), strip)
    await waitConversation(ctx)
  },
}

const PTB_03: Scenario = {
  id: 'PTB-03',
  title: '页签条 × 关项目页签（关后回首页）；左上角无小房子（POO-301 角标退役）',
  unit: 'POO-393 U1/U2',
  covers: 'PTB-03',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)

    // 左上角无小房子：项目侧栏头部只剩「项目设置」齿轮一枚按钮（POO-301
    // 的返回首页角标已随 POO-393 U2 退役）。
    const headerButtons = await ctx.js<Array<string | null>>(`(() => {
      const header = document.querySelector('[data-testid="project-tab-sidebar-header"]')
      if (!header) return []
      return Array.from(header.querySelectorAll('button')).map(b => b.getAttribute('data-testid'))
    })()`)
    ctx.check('项目侧栏头部无小房子（仅设置齿轮一枚按钮）', JSON.stringify(headerButtons) === JSON.stringify(['project-tab-settings']), headerButtons)
    ctx.check('全页无 retired 首页角标 testid', !(await domExists(ctx, '[data-testid="project-tab-home-button"]')) && !(await domExists(ctx, '[data-testid="project-home-button"]')), null)

    ctx.check('点项目页签 ×', await domClick(ctx, `[data-tab-id="${PROJECT_TAB_ID}"] button`), null)
    await ctx.until(async () => (await activeTabId(ctx)) === 'home')
    const tabs = await openTabs(ctx)
    ctx.check('项目页签已关；活动页签关闭回首页', !tabs.some(t => t.id === PROJECT_TAB_ID) && (await activeTabId(ctx)) === 'home', tabs)
    await ctx.capture('PTB-03-strip-x-closed')

    ctx.check('恢复项目页签', await ctx.js<boolean>(`window.__harness.openProjectTab({ projectId: ${JSON.stringify(PROJECT_ID)}, name: ${JSON.stringify(PROJECT_NAME)} })`), null)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
  },
}

const PTB_04: Scenario = {
  id: 'PTB-04',
  title: '项目页签内通知与账号菜单可开（冒烟）',
  unit: 'POO-393 U1',
  covers: 'PTB-04',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('打开通知菜单', await domClick(ctx, '[data-testid="topbar-notifications"]'), null)
    await ctx.until(async () => menuOpen(ctx))
    ctx.check('通知菜单内容出现', await menuOpen(ctx), null)
    await pressEscape(ctx)
    await dismissMenus(ctx)
    ctx.check('通知菜单已关', !await menuOpen(ctx), await menuItems(ctx))

    ctx.check('打开账号菜单', await domClick(ctx, '[data-testid="topbar-account"]'), null)
    await ctx.until(async () => menuOpen(ctx))
    const items = await menuItems(ctx)
    ctx.check('账号菜单含设置项（设置入口在项目页签可用）', items.some(i => i.testid === 'topbar-account-settings'), items)
    await ctx.capture('PTB-04-menus-on-project')
    await pressEscape(ctx)
    await dismissMenus(ctx)
    ctx.check('账号菜单已关', !await menuOpen(ctx), await menuItems(ctx))
  },
}

const PTB_05: Scenario = {
  id: 'PTB-05',
  title: '项目页签 ⌘, → 设置页签；返回项目后子视图与草稿保留',
  unit: 'POO-393 U1 / POO-392 U2',
  covers: 'PTB-05',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    await waitConversation(ctx)
    ctx.check('输入草稿（对话面上）', await setDraft(ctx, 'PTB-05 草稿：切页签要保留我。'), null)
    await ctx.until(async () => (await getDraft(ctx))?.includes('PTB-05 草稿') === true)
    ctx.check('开文件子视图', true, null)
    await openFilesView(ctx)
    ctx.check('文件子视图已开', (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed === 'true', await domAria(ctx, FILES_VIEW_BUTTON))

    ctx.check('⌘,（开设置页签）', await pressChord(ctx, { key: ',', meta: true }), null)
    await ctx.until(async () => (await settingsProbe(ctx)).active)
    ctx.check('设置页签激活', (await settingsProbe(ctx)).active, await settingsProbe(ctx))
    await ctx.capture('PTB-05-settings-tab-open')

    ctx.check('页签条返回项目', await domClick(ctx, `[data-tab-id="${PROJECT_TAB_ID}"]`), null)
    await ctx.until(async () => (await activeTabId(ctx)) === PROJECT_TAB_ID)
    ctx.check('子视图保留（文件视图仍激活）', (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed === 'true', await domAria(ctx, FILES_VIEW_BUTTON))
    const draft = await getDraft(ctx)
    ctx.check('草稿保留', (draft ?? '').includes('PTB-05 草稿：切页签要保留我。'), { draft })
    await ctx.capture('PTB-05-back-preserved')

    ctx.check('Esc 收文件子视图（收尾）', await pressEscape(ctx), null)
    await ctx.until(async () => (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed !== 'true')
    await closeSettingsTabIfOpen(ctx)
  },
}

const PTB_06: Scenario = {
  id: 'PTB-06',
  title: '技能/提示词 Esc 逐层退（桌面 detail→close；review→detail→close 按实现）',
  unit: 'POO-393 U3',
  covers: 'PTB-06',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    await waitConversation(ctx)

    // ── 技能视图：fixture 技能 1 条 → 桌面默认选中 → detail；Esc 关视图。
    ctx.check('打开技能视图', await ctx.js<boolean>('window.__harness.openSkillsView()'), null)
    await waitFor(ctx, '[data-testid="project-skill-detail-page"]')
    ctx.check('技能视图 detail 态（桌面默认选中首条）', await domExists(ctx, '[data-testid="project-skill-detail-page"]'), null)
    ctx.recordObservation('技能 detail 态的 overlay 探针（Esc 动作门 hasOpenOverlay 的输入）', await ctx.js<unknown>('window.__harness.overlayProbe()'))
    ctx.check('Esc（detail→close 桌面语义）', await pressEscape(ctx), null)
    ctx.check('技能视图已关且不重现（回对话）', await watchGone(ctx, '[data-testid="project-skill-detail-page"]'), { sawGhost: await domExists(ctx, '[data-testid="project-skill-detail-page"]') })
    await waitConversation(ctx)

    // ── 技能 review 层：amber 待审核行（fixture pendingReviewCount=1）。
    ctx.check('点「待审核」行进 review', await domClickByText(ctx, '[aria-label="Main navigation"]', '待审核'), null)
    await waitFor(ctx, '[data-testid="project-skill-review-panel"]')
    ctx.check('review 面板在', await domExists(ctx, '[data-testid="project-skill-review-panel"]'), null)
    ctx.check('Esc（review→detail）', await pressEscape(ctx), null)
    await waitFor(ctx, '[data-testid="project-skill-detail-page"]')
    ctx.check('退回 detail 层（视图仍开）', await domExists(ctx, '[data-testid="project-skill-detail-page"]'), null)
    ctx.check('Esc 再退（detail→close）', await pressEscape(ctx), null)
    ctx.check('视图已关且不重现', await watchGone(ctx, '[data-testid="project-skill-detail-page"]'), null)
    await ctx.capture('PTB-06-skills-esc-peeled')

    // ── 提示词视图：fixture 1 条 → 桌面默认选中 → detail；Esc 关视图。
    ctx.check('打开提示词视图', await ctx.js<boolean>('window.__harness.openPromptsView()'), null)
    await waitFor(ctx, '[data-testid="project-prompts-page"]')
    await waitFor(ctx, '[data-testid="project-prompt-detail-page"]')
    ctx.check('提示词视图 detail 态', await domExists(ctx, '[data-testid="project-prompt-detail-page"]'), null)
    ctx.check('Esc（detail→close）', await pressEscape(ctx), null)
    ctx.check('提示词视图已关且不重现', await watchGone(ctx, '[data-testid="project-prompt-detail-page"]'), null)
    await waitConversation(ctx)

    // ── 提示词 review 层：页内「打开审核」钮 → review；Esc → detail → close。
    ctx.check('再开提示词视图', await ctx.js<boolean>('window.__harness.openPromptsView()'), null)
    await waitFor(ctx, '[data-testid="project-prompts-page"]')
    ctx.check('点「打开审核」', await domClick(ctx, '[data-testid="project-prompts-open-review"]'), null)
    await waitFor(ctx, '[data-testid="project-prompt-review-panel"]')
    ctx.check('提示词 review 面板在', await domExists(ctx, '[data-testid="project-prompt-review-panel"]'), null)
    ctx.check('Esc（review→detail）', await pressEscape(ctx), null)
    await waitFor(ctx, '[data-testid="project-prompt-detail-page"]')
    ctx.check('退回提示词 detail 层', await domExists(ctx, '[data-testid="project-prompt-detail-page"]'), null)
    ctx.check('Esc 再退关视图', await pressEscape(ctx), null)
    ctx.check('提示词视图已关且不重现（review 后）', await watchGone(ctx, '[data-testid="project-prompt-detail-page"]'), null)
    await waitConversation(ctx)
    await ctx.capture('PTB-06-prompts-esc-peeled')
  },
}

const PTB_07: Scenario = {
  id: 'PTB-07',
  title: '处理中 Esc 关子视图不中断（cancelProcessing 不被触发）',
  unit: 'POO-393 U3',
  covers: 'PTB-07',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('切到运行中的会话', await gotoSession(ctx, SESSION_PROCESSING), null)
    await waitConversation(ctx)
    const before = ctx.stubCalls('cancelProcessing').length

    ctx.check('打开技能视图', await ctx.js<boolean>('window.__harness.openSkillsView()'), null)
    await waitFor(ctx, '[data-testid="project-skill-detail-page"]')
    ctx.recordObservation('处理中技能 detail 态的 overlay 探针（Esc 动作门 hasOpenOverlay 的输入）', await ctx.js<unknown>('window.__harness.overlayProbe()'))
    ctx.check('Esc 关视图（处理中）', await pressEscape(ctx), null)
    ctx.check('视图已关（Esc 后不重现；cancelProcessing 零调用另断言）', await watchGone(ctx, '[data-testid="project-skill-detail-page"]', 10000), null)
    await waitConversation(ctx)

    const after = ctx.stubCalls('cancelProcessing').length
    ctx.check('视图已关', !(await domExists(ctx, '[data-testid="project-skill-detail-page"]')), null)
    ctx.check('中断未被触发（cancelProcessing 调用数不变）', after === before, { before, after })
    await ctx.capture('PTB-07-esc-while-processing')
  },
}

const PTB_08: Scenario = {
  id: 'PTB-08',
  title: '文件页 Esc 回对话（view.projectContextBack）',
  unit: 'POO-393 U2 / POO-221 D2',
  covers: 'PTB-08',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    await waitConversation(ctx)
    await openFilesView(ctx)
    ctx.check('文件视图激活', (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed === 'true', await domAria(ctx, FILES_VIEW_BUTTON))
    ctx.check('Esc', await pressEscape(ctx), null)
    await ctx.until(async () => (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed !== 'true')
    ctx.check('回对话（文件视图收起）', (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed !== 'true', await domAria(ctx, FILES_VIEW_BUTTON))
    await ctx.capture('PTB-08-files-esc-to-chat')
  },
}

const PTB_09: Scenario = {
  id: 'PTB-09',
  title: '点当前项目页签→子视图收起回对话（TAB_REACTIVATED）、草稿保留',
  unit: 'POO-393 U3',
  covers: 'PTB-09',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    await waitConversation(ctx)
    ctx.check('输入草稿（对话面上）', await setDraft(ctx, 'PTB-09 草稿：重点签要保留我。'), null)
    await ctx.until(async () => (await getDraft(ctx))?.includes('PTB-09 草稿') === true)
    ctx.check('开技能视图', await ctx.js<boolean>('window.__harness.openSkillsView()'), null)
    await waitFor(ctx, '[data-testid="project-skill-detail-page"]')
    await openFilesView(ctx)

    // 点当前（激活的）项目页签 → reactivateTab → TAB_REACTIVATED 广播。
    ctx.check('点当前项目页签', await domClick(ctx, `[data-tab-id="${PROJECT_TAB_ID}"]`), null)
    ctx.check('技能子视图收起且不重现（TAB_REACTIVATED）', await watchGone(ctx, '[data-testid="project-skill-detail-page"]'), { sawGhost: await domExists(ctx, '[data-testid="project-skill-detail-page"]') })
    await ctx.until(async () => (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed !== 'true')

    ctx.check('技能视图收起', !(await domExists(ctx, '[data-testid="project-skill-detail-page"]')), null)
    ctx.check('文件视图收起（回对话）', (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed !== 'true', await domAria(ctx, FILES_VIEW_BUTTON))
    const draft = await getDraft(ctx)
    ctx.check('草稿保留', (draft ?? '').includes('PTB-09 草稿：重点签要保留我。'), { draft })
    ctx.check('仍在项目页签', (await activeTabId(ctx)) === PROJECT_TAB_ID, null)
    await ctx.capture('PTB-09-reactivate-collapse')
  },
}

/** POO-393 fix2 (PTB-09b): the SAME re-click contract as PTB-09, but on the
 * NO-SESSION landing-page form. The real-device walkthrough caught exactly
 * this gap: PTB-09 walks ChatPage (a selected session), whose TAB_REACTIVATED
 * listener was wired in POO-393 U3 — while the landing face
 * (ProjectConversationEmptyState) owns its OWN projectTab state and its files
 * page stayed stuck open on the re-click. */
const PTB_09B: Scenario = {
  id: 'PTB-09b',
  title: '无会话落地页：点当前项目页签→文件视图收起回对话（TAB_REACTIVATED）、落地草稿保留',
  unit: 'POO-393 U3',
  covers: 'PTB-09b',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    await waitConversation(ctx)

    // 落地页形态（生产入口）：⌘T（app.newChat → action/new-session，与 ⌘N
    // 同一入口）。已提交空间里它不建会话——项目页签内落到项目自己的空态
    // （NavigationContext C4/R3 的 empty-state intent），MainContentPanel 渲染
    // ProjectConversationEmptyState，不是 ChatPage。
    ctx.check('⌘T 新建对话入口', await pressChord(ctx, { key: 't', meta: true }), null)
    await waitFor(ctx, LANDING_SURFACE)
    ctx.check('落地页形态在（无选中会话，非 ChatPage）', (await domExists(ctx, LANDING_SURFACE)) && !(await domExists(ctx, CHAT_INPUT)), { landing: await domExists(ctx, LANDING_SURFACE), chatInput: await domExists(ctx, CHAT_INPUT) })

    // 落地草稿打进落地页自己的 composer（打字 → 开文件视图 → 重点签）。
    ctx.check('输入落地草稿', await setDraft(ctx, 'PTB-09b 草稿：落地页重点签。', LANDING_EDITOR), null)
    await ctx.until(async () => ((await getDraft(ctx, LANDING_EDITOR)) ?? '').includes('PTB-09b 草稿'))

    // 打开文件视图（落地页头部文件按钮 = 生产入口），返回对话箭头出现。
    await openFilesView(ctx)
    ctx.check('文件视图激活', (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed === 'true', await domAria(ctx, FILES_VIEW_BUTTON))
    ctx.check('文件库面板挂载', await domExists(ctx, '[data-testid="pc-library"]'), null)
    ctx.check('返回对话箭头在', await domExists(ctx, LANDING_BACK_TO_CHAT), null)

    // 点当前（激活的）项目页签 → reactivateTab → TAB_REACTIVATED 广播 →
    // 落地页监听把 projectTab 收回 messages。
    ctx.check('点当前项目页签', await domClick(ctx, `[data-tab-id="${PROJECT_TAB_ID}"]`), null)
    await ctx.until(async () => (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed !== 'true')

    ctx.check('文件视图收起（回对话起点）', (await domAria(ctx, FILES_VIEW_BUTTON))?.ariaPressed !== 'true', await domAria(ctx, FILES_VIEW_BUTTON))
    ctx.check('返回对话箭头已撤', !(await domExists(ctx, LANDING_BACK_TO_CHAT)), null)
    ctx.check('落地页对话面在（composer 可见）', await domExists(ctx, LANDING_EDITOR), null)
    const draft = await getDraft(ctx, LANDING_EDITOR)
    ctx.check('落地草稿保留', (draft ?? '').includes('PTB-09b 草稿：落地页重点签。'), { draft })
    ctx.check('仍在项目页签', (await activeTabId(ctx)) === PROJECT_TAB_ID, null)
    await ctx.capture('PTB-09b-landing-reactivate-collapse')

    // 收尾卫生：恢复选中会话（后续场景的基线形态）。
    ctx.check('恢复选中会话', await gotoSession(ctx, SESSION_PROJECT), null)
    await waitConversation(ctx)
  },
}

const PTB_10: Scenario = {
  id: 'PTB-10',
  title: '项目设置脏确认：改→Esc→确认框→继续编辑保留 / 放弃丢弃重开见已存值',
  unit: 'POO-393 U4',
  covers: 'PTB-10',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.check('打开项目设置对话框', await domClick(ctx, SETTINGS_GEAR), null)
    await waitFor(ctx, SETTINGS_DIALOG)
    const saved = ctx.pmSummary()

    ctx.check('改名（脏）', await setInputValue(ctx, SETTINGS_NAME, 'Apollo 项目空间-草稿'), null)
    ctx.check('Esc 触发关闭路径', await pressEscape(ctx), null)
    await waitFor(ctx, DIRTY_CONFIRM)
    ctx.check('放弃未保存确认框出现', await domExists(ctx, DIRTY_CONFIRM), await ctx.dialogs())

    // 继续编辑：确认框取消 → 对话框与草稿都还在。
    ctx.check('点「继续编辑」', await domClickVisible(ctx, '[data-testid="confirm-dialog-cancel"]'), null)
    await ctx.until(async () => !(await domExists(ctx, DIRTY_CONFIRM)))
    ctx.check('确认框已关（继续编辑）', !(await domExists(ctx, DIRTY_CONFIRM)), { confirmStillOpen: await domExists(ctx, DIRTY_CONFIRM) })
    ctx.check('对话框仍在', await domExists(ctx, SETTINGS_DIALOG), null)
    ctx.check('草稿保留', (await inputValue(ctx, SETTINGS_NAME)) === 'Apollo 项目空间-草稿', { value: await inputValue(ctx, SETTINGS_NAME) })
    await ctx.capture('PTB-10-dirty-continue-editing')

    // 放弃：确认 → 对话框关闭且不保存；重开见已存值。
    ctx.check('Esc 再次触发', await pressEscape(ctx), null)
    await waitFor(ctx, DIRTY_CONFIRM)
    ctx.check('点「放弃」', await domClickVisible(ctx, '[data-testid="confirm-dialog-action"]'), null)
    await ctx.until(async () => !(await domExists(ctx, SETTINGS_DIALOG)))
    ctx.check('确认框已关（放弃）', !(await domExists(ctx, DIRTY_CONFIRM)), { confirmStillOpen: await domExists(ctx, DIRTY_CONFIRM) })
    ctx.check('保存未被调用（放弃路径不落线）', ctx.pmCalls().every(c => c.method !== 'pmUpdateProject'), ctx.pmCalls().filter(c => c.method === 'pmUpdateProject'))

    ctx.check('重开设置', await domClick(ctx, SETTINGS_GEAR), null)
    await waitFor(ctx, SETTINGS_DIALOG)
    const reopened = await inputValue(ctx, SETTINGS_NAME)
    ctx.check('重开见已存值（丢弃生效）', reopened === saved.name, { reopened, saved: saved.name })
    await ctx.capture('PTB-10-dirty-discard-reopen')

    // 收尾：干净关闭（Esc 直关）。
    ctx.check('Esc 干净关闭', await pressEscape(ctx), null)
    await ctx.until(async () => !(await domExists(ctx, SETTINGS_DIALOG)), 8000)
    if (await domExists(ctx, SETTINGS_DIALOG)) {
      ctx.recordObservation('干净关闭第一段 Esc 未生效，定向 Esc 重试', await ctx.js<unknown>('window.__harness.overlayProbe()'))
      await ctx.js<boolean>(`window.__harness.pressEscapeOn('${SETTINGS_DIALOG}')`)
      await ctx.until(async () => !(await domExists(ctx, SETTINGS_DIALOG)))
    }
  },
}

const PTB_11: Scenario = {
  id: 'PTB-11',
  title: '保存路径不弹确认；saving 中 Esc 冻结（对话框不关）；保存落地页签标题随动',
  unit: 'POO-393 U4',
  covers: 'PTB-11',
  status: 'implemented',
  async run(ctx) {
    await ensureProjectTab(ctx)
    ctx.setPmLatency(1200)
    try {
      ctx.check('打开项目设置对话框', await domClick(ctx, SETTINGS_GEAR), null)
      await waitFor(ctx, SETTINGS_DIALOG)
      ctx.check('改名（脏）', await setInputValue(ctx, SETTINGS_NAME, 'Apollo 项目空间-已存'), null)

      ctx.check('点保存', await domClick(ctx, '[data-testid="project-settings-save"]'), null)
      await waitFor(ctx, '[data-testid="project-settings-saving"]')
      ctx.check('saving 态可见；保存钮禁用', (await domAria(ctx, '[data-testid="project-settings-save"]'))?.disabled === true, await domAria(ctx, '[data-testid="project-settings-save"]'))

      // saving 中 Esc：所有关闭路径冻结——对话框不关、也不问放弃。
      ctx.check('saving 中按 Esc', await pressEscape(ctx), null)
      await new Promise(r => setTimeout(r, 400))
      ctx.check('对话框仍在（冻结，未问放弃）', (await domExists(ctx, SETTINGS_DIALOG)) && !(await domExists(ctx, DIRTY_CONFIRM)), { dialog: await domExists(ctx, SETTINGS_DIALOG), confirm: await domExists(ctx, DIRTY_CONFIRM) })
      await ctx.capture('PTB-11-saving-frozen')

      // 落地：saving 消失（保存落线）→ 不再重现 → 对话框直关（保存路径不经确认框）→ toast。
      await ctx.until(async () => !(await domExists(ctx, '[data-testid="project-settings-saving"]')))
      ctx.check('saving 结束且不重现', await watchGone(ctx, '[data-testid="project-settings-saving"]', 3000), null)
      await ctx.until(async () => !(await domExists(ctx, SETTINGS_DIALOG)))
      ctx.check('保存路径不弹放弃确认', !(await domExists(ctx, DIRTY_CONFIRM)), null)
      const pm = ctx.pmCalls().filter(c => c.method === 'pmUpdateProject')
      ctx.check('pmUpdateProject 成功落地', pm.length >= 1 && pm[pm.length - 1]!.outcome === 'ok', pm)
      ctx.check('成功 toast（已保存）', (await toasts(ctx)).some(t => t.text.includes('已保存')), await toasts(ctx))
      const strip = await stripTabs(ctx)
      ctx.check('页签标题随保存刷新', strip.some(t => t.id === PROJECT_TAB_ID && t.title.includes('已存')), strip)
    } finally {
      ctx.setPmLatency(40)
    }
  },
}

const PTB_13: Scenario = {
  id: 'PTB-13',
  title: '个人项目形态走查',
  unit: 'POO-393 U1-U4',
  covers: 'PTB-13',
  status: 'skipped',
  skipReason: 'harness 基座是已提交「企业空间」fixture（ProductSpaceProvider 单宿主）；个人空间形态需要独立的宿主变体（kind=personal 的空间值 + 个人会话装配 + 无企业 id 的页签 payload），单宿主单窗口内无法同轮切换。顶栏常驻/Esc/脏确认走同一生产分支（isProjectTabLayout），企业形态已覆盖；个人形态归真机走查。',
  async run() {
    throw new Error('PTB-13 is registered as skipped — it must never be selected for a run')
  },
}

/** PTB 场景注册顺序（与卡片验收号对齐；PTB-12 不在本卡派发范围）。 */
export const ptbScenarios: Scenario[] = [
  PTB_01,
  PTB_02,
  PTB_03,
  PTB_04,
  PTB_05,
  PTB_06,
  PTB_07,
  PTB_08,
  PTB_09,
  PTB_09B,
  PTB_10,
  PTB_11,
  PTB_13,
]
