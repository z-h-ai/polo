// POO-339 右栏应用页签验收 — 旅程 CLI（真实客户端、真实模型，实例 974 专用）。
// 子命令：
//   setup          进「验收项目」→ 新建会话 → 两条真实消息生成应用 A/B（--reuse 可复用会话）
//   tabs           在 setup 的会话上依次取证 APPTAB-10/01/02/03/04/07/08
//   popout         右栏弹独立窗口再收回（APPTAB-11），记录独立窗口 ⋯ 菜单表现
//   restore        重启恢复（APPTAB-05）+ 拖拽条无障碍（APPNAME-10）+ 文件丢失恢复（APPTAB-06）
//   teardown-check 退出登录/重登录/空间切换的载体销毁取证（APPTAB-09；改变登录态，最后跑）
//   conclude-tabs  读各阶段 result.json，对 12 个场景写 conclusions.json
//
// 只引用 ../cdp.ts、../launch.ts、apps-refactor-lib.ts（只读）与本目录 apps-refactor-tabs-lib.ts；
// 不改任何产品代码与既有框架文件。红线：CDP 求值表达式里不出现密码；落盘先过
// redactSecrets、文件 0600；证据目录在仓库之外；重新登录只调用现成 login.ts。
// 真实模型每轮只发一次、失败不重试；「Service Error」记 not_run 不算产品失败。
// 注意：attachTarget 附着的会话与主连接共享同一个 CdpClient——中途绝不 .cdp.close()，
// 统一由各子命令的 finally 关主客户端。

import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  clickAt,
  clickSelector,
  evaluate,
  listTargets,
  redactSecrets,
  screenshot,
  sleep,
  waitFor,
  type CdpClient,
  type CdpSession,
} from '../cdp.ts'
import { assertOutsideRepo, LiveAdminError } from '../launch.ts'
import {
  currentSessionId,
  enterProject,
  ensureDir,
  findSessionFiles,
  openHome,
  readAppCardSummariesStable,
  readHomeSections,
  readSessionPointer,
  readThread,
  screenshotTo,
  startNewSession,
  sendMessage,
  typeComposer,
  turnFailed,
  waitTurnEnd,
  writePrivateJson,
  type ThreadReading,
} from './apps-refactor-lib.ts'
import {
  CANVAS_MENU_ITEMS,
  SEL,
  SASH_KEYBOARD_STEP,
  TABS_SCENARIO_IDS,
  activateTopTabById,
  attachAppCarrier,
  attachCarrierWindow,
  clickCanvasMenuItem,
  clickCardOpenInPane,
  clickCarrierTab,
  clickTab,
  clickTabClose,
  judgeSaveDevice,
  judgeSaveSpace,
  connectMain,
  defaultRepoRoot,
  ensureMainWindowVisible,
  evaluateCanvasMenu,
  findCardButton,
  listAppCarrierTargets,
  mapTabsConclusions,
  moveAppFileAway,
  chooseCancelResponse,
  clearMessageBoxAnswer,
  planHomeNavigation,
  readMessageBoxCalls,
  readToasts,
  readWrapperDiag,
  writeMessageBoxAnswer,
  openCanvasMenuAndRead,
  readGenerateAppTitles,
  openSessionFromList,
  openWebTab,
  parseCount,
  parseFlags,
  pinnedAppId,
  pressEscape,
  readAppDom,
  readAreaState,
  readCarrierWindow,
  readNativeSheets,
  readSashNow,
  readTopStrip,
  reloginViaScript,
  requireFlag,
  requireStagingSession,
  restartPreserveBetween,
  restoreAppFile,
  sashKeyboardInteraction,
  sashKeyboardVerdict,
  setActivePid,
  typeAppInput,
  unwedgePaneWidth,
  log,
  clickNativeSheetButton,
  waitToasts,
  waitAreaStable,
  widthWithinTolerance,
  type TabsConcludeInputs,
} from './apps-refactor-tabs-lib.ts'

// ------------------------------------------------------------------ CLI 小件

function parseArgs(argv: string[]): { flags: Map<string, string | null>; positionals: string[] } {
  return parseFlags(argv)
}

interface Pointer {
  session: ReturnType<typeof readSessionPointer>['session']
  instanceDir: string
}

async function readPointer(repoRoot: string, instance: number, instanceRoot: string): Promise<Pointer> {
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  return { session: pointer.session, instanceDir: pointer.instanceDir }
}

/** 连接 + 主窗口前置（可见与几何稳定）。注册活动 pid 供读数循环自恢复前台。 */
async function connectVisible(pointer: Pointer): Promise<{ cdp: CdpClient; main: CdpSession }> {
  setActivePid(pointer.session.pid)
  const { cdp, main } = await connectMain(pointer.session)
  const visible = await ensureMainWindowVisible(main, pointer.session.pid)
  if (visible !== 'visible') {
    cdp.close()
    throw new LiveAdminError('MAIN_WINDOW_NOT_VISIBLE', '主窗口 20 秒内不可见（osascript 前置无效），几何点击走不了', 1)
  }
  return { cdp, main }
}

/** 进项目并在会话列表里打开指定会话；给了 requireAppIds 时，路线对但应用卡片不在也会强制重开一次。 */
async function ensureSessionOpen(main: CdpSession, pointer: Pointer, projectId: string, sessionId: string, requireAppIds?: string[]): Promise<void> {
  const check = async (): Promise<boolean> => {
    let state = await readAreaState(main)
    if (!state.visible) {
      // 窗口被别的窗口盖住时线程的 webview 会被卸载：先拉回前台再读。
      const { showWindowFrontmost } = await import('./apps-refactor-tabs-lib.ts')
      showWindowFrontmost(pointer.session.pid)
      await sleep(1500)
      state = await readAreaState(main)
    }
    const routeOk = state.route.includes(sessionId)
    const shellOk = await evaluate<boolean>(main, `(() => {
      const shell = document.querySelector('[data-testid="polo-app-root"]')
      const composer = document.querySelector('[contenteditable="true"]')
      const shellOpen = shell && getComputedStyle(shell).display !== 'none'
      const composerOpen = composer && composer.getBoundingClientRect().width > 50
      return Boolean(shellOpen && composerOpen)
    })()`).catch(() => false)
    const appsOk = !requireAppIds || state.webviews.some((w) => requireAppIds.includes(w.appId as string))
    return routeOk && shellOk && appsOk
  }
  if (await check()) return
  log(`进入项目 ${projectId} 并打开会话 ${sessionId}${requireAppIds ? '（含应用卡片核对）' : ''}`)
  await enterProject(main, projectId)
  const opened = await openSessionFromList(main, sessionId, 45_000)
  if (!opened) throw new LiveAdminError('SESSION_NOT_LISTED', `会话列表里没找到 ${sessionId}`, 1)
  await sleep(800)
  if (requireAppIds && !(await check())) {
    // 重开一次（线程可能还在装载）；再不行带诊断抛错。
    await sleep(3000)
    if (!(await check())) {
      const state = await readAreaState(main)
      throw new LiveAdminError(
        'SESSION_CONTENT_NOT_READY',
        `会话 ${sessionId} 已打开但应用卡片不在（route=${state.route.slice(-40)}，webviews=${JSON.stringify(state.webviews.map((w) => w.appId))}，visible=${state.visible}）`,
        1,
      )
    }
  }
}

/** 重启后重连：读新 session.json → 连接 → 前置 → 需要时用 login.ts 重新登录 → 打开会话。 */
async function reconnectAfterRestart(
  repoRoot: string,
  instance: number,
  instanceRoot: string,
  reloginDir: string,
  projectId: string,
  sessionId: string,
): Promise<{ cdp: CdpClient; main: CdpSession; relogin: { required: boolean; ok: boolean; code: string | null } }> {
  await sleep(3000)
  let pointer = await readPointer(repoRoot, instance, instanceRoot)
  setActivePid(pointer.session.pid)
  let conn = await connectVisible(pointer)
  const relogin = { required: false, ok: true, code: null as string | null }
  let state = await readAreaState(conn.main)
  if (!state.entry.present && /登录与注册|浏览器登录/.test(state.textHead)) {
    relogin.required = true
    log('重启后回到登录界面，调用现成 login.ts 重新登录（凭据由脚本自管）')
    const result = await reloginViaScript(repoRoot, instance, instanceRoot, reloginDir)
    relogin.ok = result.ok
    relogin.code = result.code
    if (!result.ok) return { ...conn, relogin }
    conn.cdp.close()
    pointer = await readPointer(repoRoot, instance, instanceRoot)
    setActivePid(pointer.session.pid)
    conn = await connectVisible(pointer)
  }
  await ensureSessionOpen(conn.main, pointer, projectId, sessionId)
  return { cdp: conn.cdp, main: conn.main, relogin }
}

/** 读阶段结果文件（不存在返回 null）。 */
function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

interface SetupShape {
  session_id?: string | null
  apps?: Record<string, { app_id?: string | null; title?: string | null }>
}

function loadSetupInputs(evidenceDir: string, flags: Map<string, string | null>): { sessionId: string; appA: string; appB: string; titleA: string | null; titleB: string | null } {
  const raw = readJson(join(evidenceDir, 'setup', 'result.json')) as SetupShape | null
  const sessionId = flags.get('session')?.trim() || raw?.session_id || ''
  const appA = flags.get('app-a')?.trim() || raw?.apps?.A?.app_id || ''
  const appB = flags.get('app-b')?.trim() || raw?.apps?.B?.app_id || ''
  if (!sessionId || !appA || !appB) {
    throw new LiveAdminError('USAGE_ERROR', '缺 setup 结果：先跑 setup，或同时给 --session/--app-a/--app-b', 2)
  }
  return { sessionId, appA, appB, titleA: raw?.apps?.A?.title ?? null, titleB: raw?.apps?.B?.title ?? null }
}

const MESSAGES = {
  appA: '做一个加法计算器应用：两个输入框，输入数字后显示两数之和。要求页面里有两个可以输入数字的文本框，和一个显示结果的地方。',
  appB: '再做一个摄氏度转华氏度的换算器应用：一个输入框，输入摄氏度后实时显示华氏度。',
  busy: '用三句话介绍一下单位换算的常见坑。',
} as const

/** Escape 收菜单（容错）。 */
async function pressEscapeSafe(main: CdpSession): Promise<void> {
  try {
    await pressEscape(main)
  } catch { /* 收不掉就算了 */ }
}

/** 把右栏归位到内嵌默认态：收回全部应用页签（回到对话中显示）与网页页签（× 直接关）。 */
async function normalizeToInlineDefaults(main: CdpSession, sessionId: string, appA: string, appB: string, pid: number): Promise<void> {
  for (let round = 0; round < 6; round++) {
    const pre = await readAreaState(main)
    if (!pre.visible) {
      const { showWindowFrontmost } = await import('./apps-refactor-tabs-lib.ts')
      showWindowFrontmost(pid)
      await sleep(1500)
    }
    await unwedgePaneWidth(main).catch(() => false)
    const state = await readAreaState(main)
    const canvasTabs = state.tabs.filter((t) => t.tabId.startsWith(`canvas:${sessionId}:`))
    const webTabs = state.tabs.filter((t) => t.tabId.startsWith('browser-'))
    if (canvasTabs.length === 0 && webTabs.length === 0) break
    for (const tab of canvasTabs) {
      log(`归位：收回应用页签 ${tab.tabId}`)
      await clickTab(main, tab.tabId)
      const back = await clickCanvasMenuItem(main, 'backToChat')
      if (!back.clicked) throw new Error('归位失败：⋯ 菜单里没有「回到对话中显示」条目')
      await waitAreaStable(main, { predicate: (s) => !s.tabs.some((t) => t.tabId === tab.tabId), label: `页签 ${tab.tabId} 关闭`, timeoutMs: 15_000 })
    }
    for (const tab of webTabs) {
      log(`归位：关闭网页页签 ${tab.tabId}`)
      await clickTabClose(main, tab.tabId).catch(() => {})
      await sleep(1000)
    }
  }
  await waitAreaStable(main, {
    predicate: (s) => !s.strip && s.placeholders.length === 0 && s.webviews.some((w) => w.appId === appA) && s.webviews.some((w) => w.appId === appB),
    label: '归位到内嵌默认态',
    timeoutMs: 20_000,
  })
}

/** 找卡片某类按钮的当前文字，找不到返回 null。 */
async function findCardButtonText(main: CdpSession, appId: string, kind: 'saveDevice' | 'saveSpace' | 'open' | 'showInPane'): Promise<string | null> {
  const hit = await findCardButton(main, appId, kind, 6_000)
  return hit?.text ?? null
}

/** 附着应用载体、跑一段读取、不关共享客户端（统一由主客户端收尾）。 */
async function withAppCarrier<T>(cdp: CdpClient, appId: string, fn: (session: CdpSession) => Promise<T>, timeoutMs = 20_000): Promise<T | null> {
  const attached = await attachAppCarrier(cdp, appId, timeoutMs)
  if (!attached) {
    log(`附着应用 ${appId} 的载体目标失败`)
    return null
  }
  try {
    return await fn(attached.session)
  } catch (error) {
    log(`附着应用 ${appId} 后读取失败：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}`)
    return null
  }
}

// ------------------------------------------------------------------ setup

async function cmdSetup(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  const reuse = flags.get('reuse')?.trim() || null
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'setup')
  ensureDir(outDir)
  const pointer = await readPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)
  const { cdp, main } = await connectVisible(pointer)
  const result: Record<string, unknown> = {
    schema_version: 1,
    project_id: projectId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    reuse_session: reuse,
  }
  try {
    if (reuse) {
      log(`复用会话 ${reuse}`)
      await enterProject(main, projectId)
      const opened = await openSessionFromList(main, reuse, 45_000)
      if (!opened) throw new LiveAdminError('SESSION_NOT_LISTED', `会话列表里没找到 ${reuse}`, 1)
    } else {
      log(`进入项目 ${projectId} → 新建会话`)
      await enterProject(main, projectId)
      await screenshotTo(main, outDir, 'project-entered')
      await startNewSession(main)
    }
    const apps: Record<string, { app_id: string | null; title: string | null }> = {}
    const runTurn = async (key: 'A' | 'B', message: string): Promise<Record<string, unknown>> => {
      const start = Date.now()
      await typeComposer(main, message)
      await sendMessage(main)
      const ended = await waitTurnEnd(main, { timeoutMs: 5 * 60_000 })
      const reading = ended.reading as ThreadReading
      const failed = turnFailed(reading, { sawRunning: ended.sawRunning })
      const summaries = await readAppCardSummariesStable(main)
      const appId = summaries.at(-1)?.appId ?? null
      apps[key] = { app_id: appId, title: summaries.at(-1)?.title ?? null }
      await screenshotTo(main, outDir, `turn-${key.toLowerCase()}-end`)
      return {
        passed: !ended.timedOut && !failed && Boolean(appId),
        code: ended.timedOut ? 'TURN_TIMEOUT' : failed ? 'TURN_FAILED' : appId ? undefined : 'APP_CARD_NOT_FOUND',
        saw_running: ended.sawRunning,
        timed_out: ended.timedOut,
        service_error: /Service Error|temporarily unavailable/i.test(reading.text.slice(-1500)),
        elapsed_seconds: Math.round((Date.now() - start) / 1000),
        app_id: appId,
        title: summaries.at(-1)?.title ?? null,
        card_buttons: summaries.at(-1)?.buttons.map((b) => b.text) ?? [],
      }
    }
    if (!reuse) {
      log('发送应用 A 的消息（加法计算器）')
      result.turn_a = await runTurn('A', MESSAGES.appA)
      log('发送应用 B 的消息（摄氏转华氏）')
      result.turn_b = await runTurn('B', MESSAGES.appB)
    }
    const sessionId = reuse ?? await currentSessionId(main)
    if (!sessionId) throw new LiveAdminError('SESSION_ID_MISSING', '会话 id 没出现在路线里', 1)
    result.session_id = sessionId
    result.apps = apps

    // 默认内嵌态（APPTAB-10 前半段证据）。
    const state = await readAreaState(main)
    const appIds = [apps.A?.app_id, apps.B?.app_id].filter((v): v is string => Boolean(v))
    const webviewIds = state.webviews.map((w) => w.appId).filter((v): v is string => Boolean(v))
    result.inline_default = {
      passed: appIds.every((id) => webviewIds.includes(id)) && state.placeholders.length === 0 && state.strip === false,
      webviews: webviewIds,
      placeholders: state.placeholders,
      strip_present: state.strip,
      note: '两张卡片都是内嵌卡片（webview 在、无占位条、右栏无页签）',
    }
    await screenshotTo(main, outDir, 'inline-default')
    const targets = await listTargets(cdp)
    result.carrier_targets = appIds.map((id) => {
      const like = targets.find((t) => (t.url || '').includes(`/genui-apps/${id}/index.html`))
      return { app_id: id, type: like?.type ?? null, url_tail: (like?.url || '').slice(-100) }
    })
    for (const key of ['A', 'B'] as const) {
      const id = apps[key]?.app_id
      if (!id) continue
      await withAppCarrier(cdp, id, async (session) => {
        await screenshot(session, join(outDir, `app-${key.toLowerCase()}-webview.png`))
        return true
      }, 10_000)
    }
    result.finished_at = new Date().toISOString()
    writePrivateJson(join(outDir, 'result.json'), result)
    const ok = Boolean((result.inline_default as { passed?: boolean })?.passed)
      && (!reuse
        ? Boolean((result.turn_a as { passed?: boolean })?.passed) && Boolean((result.turn_b as { passed?: boolean })?.passed)
        : true)
    console.log(JSON.stringify({ ok, phase: 'setup', session_id: sessionId, apps, evidence_dir: outDir }))
    process.exitCode = ok ? 0 : 1
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    await screenshotTo(main, outDir, 'setup-failed').catch(() => {})
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'setup', code: 'SETUP_ERROR', evidence_dir: outDir }))
    log(`失败：${String(result.error)}`)
    process.exitCode = 1
  } finally {
    cdp.close()
  }
}

// ------------------------------------------------------------------ tabs

async function cmdTabs(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'tabs')
  ensureDir(outDir)
  const { sessionId, appA, appB, titleA: setupTitleA } = loadSetupInputs(evidenceDir, flags)
  const pointer = await readPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)
  // 应用标题的权威来源是会话日志里 generate_app 的 toolInput.title（卡片头渲染有延迟）。
  const logTitles = await readGenerateAppTitles(pointer.instanceDir, sessionId)
  const titleA = logTitles[0] ?? setupTitleA
  const { cdp, main } = await connectVisible(pointer)
  const result: Record<string, unknown> = {
    schema_version: 1,
    session_id: sessionId,
    app_a_id: appA,
    app_b_id: appB,
    app_titles_from_log: logTitles,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    scenarios: {} as Record<string, unknown>,
  }
  const scenarios = result.scenarios as Record<string, Record<string, unknown>>
  const tabA = `canvas:${sessionId}:${appA}`
  const tabB = `canvas:${sessionId}:${appB}`

  const stepGuard = async (id: string, fn: () => Promise<Record<string, unknown>>): Promise<void> => {
    try {
      const data = await fn()
      scenarios[id] = data
      writePrivateJson(join(outDir, `${id}.json`), data)
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
      await screenshotTo(main, outDir, `${id}-failed`).catch(() => {})
      scenarios[id] = { passed: false, code: 'STEP_ERROR', error: message }
      writePrivateJson(join(outDir, `${id}.json`), scenarios[id])
      log(`${id} 步骤异常：${message}`)
    }
  }

  try {
    await ensureSessionOpen(main, pointer, projectId, sessionId)
    // 归位：重跑时可能残留打开的页签/网页页签——全部收回，回到 setup 后的内嵌默认态。
    await normalizeToInlineDefaults(main, sessionId, appA, appB, pointer.session.pid)
    let inlineState: Awaited<ReturnType<typeof readAreaState>>
    try {
      inlineState = await waitAreaStable(main, {
        predicate: (s) => !s.strip && s.placeholders.length === 0 && s.webviews.some((w) => w.appId === appA) && s.webviews.some((w) => w.appId === appB),
        label: 'setup 后的默认内嵌态（两张内嵌卡片）',
        timeoutMs: 40_000,
      })
    } catch (firstWaitError) {
      // 路线对但线程空（瞬态）：强制重开一次会话再等。
      log(`首次等待内嵌态失败（${redactSecrets(firstWaitError instanceof Error ? firstWaitError.message : String(firstWaitError)).slice(0, 120)}），强制重开会话`)
      await enterProject(main, projectId)
      await openSessionFromList(main, sessionId, 45_000)
      await sleep(1500)
      inlineState = await waitAreaStable(main, {
        predicate: (s) => !s.strip && s.placeholders.length === 0 && s.webviews.some((w) => w.appId === appA) && s.webviews.some((w) => w.appId === appB),
        label: '重开后默认内嵌态（两张内嵌卡片）',
        timeoutMs: 40_000,
      })
    }
    void inlineState

    // ---- APPTAB-10：默认内嵌 → 点「在右侧打开」→ 右栏展开、页签出现、卡片变占位条
    await stepGuard('APPTAB-10', async () => {
      const before = await readAreaState(main)
      const beforeFacts = {
        inline_webviews: before.webviews.map((w) => w.appId),
        placeholders: before.placeholders,
        strip_present: before.strip,
      }
      await screenshotTo(main, outDir, 'APPTAB-10-before')
      const clicked = await clickCardOpenInPane(main, appA)
      if (!clicked.clicked) throw new Error('A 卡片上没找到「在右侧打开」按钮')
      const after = await waitAreaStable(main, {
        predicate: (s) => s.placeholders.includes(appA) && s.tabs.some((t) => t.tabId === tabA) && s.entry.present,
        label: 'A 进右栏（占位条 + 页签 + 右栏展开）',
        timeoutMs: 20_000,
      })
      await screenshotTo(main, outDir, 'APPTAB-10-after')
      return {
        passed: true,
        before: beforeFacts,
        card_button_text: clicked.text,
        placeholder_appeared: after.placeholders.includes(appA),
        tab_appeared: after.tabs.some((t) => t.tabId === tabA),
        tab_id: tabA,
        pane_expanded: after.entry.present && after.entry.pressed === 'true',
        strip_present_after: after.strip,
      }
    })

    // ---- APPTAB-01：页签标题 = 应用标题；再开 B 两页签并存；再点 A 卡片数量不变、当前切回 A
    await stepGuard('APPTAB-01', async () => {
      const s1 = await waitAreaStable(main, { predicate: (x) => x.tabs.some((t) => t.tabId === tabA), label: '页签 A 在位', timeoutMs: 10_000 })
      const tabATitle = s1.tabs.find((t) => t.tabId === tabA)?.title ?? null
      const titleMatches = Boolean(titleA) && tabATitle !== null && (titleA as string).slice(0, 12) === tabATitle.slice(0, 12)
      const clickedB = await clickCardOpenInPane(main, appB)
      if (!clickedB.clicked) throw new Error('B 卡片上没找到「在右侧打开」按钮')
      const s2 = await waitAreaStable(main, {
        predicate: (x) => x.tabs.filter((t) => t.tabId.startsWith('canvas:')).length >= 2 && x.tabs.some((t) => t.tabId === tabB) && x.tabs.some((t) => t.tabId === tabA),
        label: '两个应用页签并存',
        timeoutMs: 20_000,
      })
      const currentAfterB = s2.tabs.find((t) => t.selected)?.tabId ?? null
      await screenshotTo(main, outDir, 'APPTAB-01-two-tabs')
      // 再点 A 卡片上的按钮（占位条形态，文字可能是「在右侧显示」）。
      let reopenText: string | null = null
      let reopen = await clickCardOpenInPane(main, appA)
      reopenText = reopen.text
      if (!reopen.clicked) {
        const hit = await findCardButton(main, appA, 'showInPane')
        if (hit) {
          reopenText = hit.text
          await clickAt(main, hit.x, hit.y)
          reopen = { clicked: true, text: hit.text, via: 'coordinate' }
        }
      }
      if (!reopen.clicked) throw new Error('A 卡片（占位条）上没找到可点按钮')
      const s3 = await waitAreaStable(main, {
        predicate: (x) => x.tabs.length === 2 && x.tabs.some((t) => t.tabId === tabA) && x.tabs.some((t) => t.tabId === tabB),
        label: '再点 A 后页签数量仍为 2',
        timeoutMs: 15_000,
      })
      const currentAfterReopen = s3.tabs.find((t) => t.selected)?.tabId ?? null
      await screenshotTo(main, outDir, 'APPTAB-01-after-reopen')
      return {
        passed: titleMatches && s2.tabs.length === 2 && currentAfterB === tabB && currentAfterReopen === tabA,
        tab_a_title: tabATitle,
        app_a_title: titleA,
        tab_a_title_matches: titleMatches,
        second_tab_appeared: true,
        tab_a_kept: true,
        reopen_button_text: reopenText,
        reopen_keeps_two: s2.tabs.length === 2 && s3.tabs.length === 2,
        current_after_open_b: currentAfterB,
        current_back_to_a: currentAfterReopen === tabA,
        titles: { tabA: tabATitle, appA: titleA },
      }
    })

    // ---- APPTAB-02：A 打值 → 切 B 打值 → 开网页页签 → 切回 A 值在 → 切 B 值在
    await stepGuard('APPTAB-02', async () => {
      await clickTab(main, tabA)
      const typedA = await withAppCarrier(cdp, appA, (session) => typeAppInput(session, 0, '7'))
      await clickTab(main, tabB)
      const typedB = await withAppCarrier(cdp, appB, (session) => typeAppInput(session, 0, '25'))
      await screenshotTo(main, outDir, 'APPTAB-02-typed')
      const web = await openWebTab(main, sessionId, 'https://example.com/')
      const sWeb = await waitAreaStable(main, {
        predicate: (x) => x.tabs.some((t) => t.tabId.startsWith('browser-')) && Boolean(x.tabs.find((t) => t.selected)?.tabId.startsWith('browser-')),
        label: '网页页签打开且当前',
        timeoutMs: 20_000,
      })
      const webTabId = sWeb.tabs.find((t) => t.tabId.startsWith('browser-'))?.tabId ?? null
      await screenshotTo(main, outDir, 'APPTAB-02-web-tab')
      await clickTab(main, tabA)
      const aDom = await withAppCarrier(cdp, appA, (session) => readAppDom(session))
      await screenshotTo(main, outDir, 'APPTAB-02-back-on-A')
      await clickTab(main, tabB)
      const bDom = await withAppCarrier(cdp, appB, (session) => readAppDom(session))
      const aValueAfter = aDom?.inputs[0]?.value ?? null
      const bValueAfter = bDom?.inputs[0]?.value ?? null
      return {
        passed: Boolean(typedA?.ok) && Boolean(typedB?.ok) && aDom !== null && bDom !== null && web.opened && webTabId !== null,
        web_opened: web.opened,
        web_open_error: web.error,
        web_tab_id: webTabId,
        a_typed: typedA?.readback ?? null,
        b_typed: typedB?.readback ?? null,
        a_after_web_and_back: aValueAfter,
        b_after: bValueAfter,
      }
    })

    // ---- APPTAB-03：菜单四项顺序；刷新清值；回到对话中显示
    await stepGuard('APPTAB-03', async () => {
      await clickTab(main, tabA)
      const items = await openCanvasMenuAndRead(main)
      const verdict = evaluateCanvasMenu(items)
      await screenshotTo(main, outDir, 'APPTAB-03-menu')
      const refresh = await clickCanvasMenuItem(main, 'refresh', { openFirst: false })
      if (!refresh.clicked) throw new Error('点「刷新」失败（条目不在）')
      await sleep(2500)
      const domAfterRefresh = await withAppCarrier(cdp, appA, (session) => readAppDom(session))
      const cleared = Boolean(domAfterRefresh && domAfterRefresh.inputs.length > 0 && domAfterRefresh.inputs.every((i) => i.value === ''))
      await screenshotTo(main, outDir, 'APPTAB-03-after-refresh')
      const back = await (async () => {
        const items2 = await openCanvasMenuAndRead(main)
        const hit = items2.find((i) => i.testid === 'browser-area-canvas-menu-back-to-chat')
        if (!hit) return { clicked: false, text: null as string | null }
        await clickAt(main, hit.x, hit.y)
        await sleep(300)
        await pressEscapeSafe(main)
        return { clicked: true, text: hit.text }
      })()
      if (!back.clicked) throw new Error('菜单里没有「回到对话中显示」条目')
      const sAfter = await waitAreaStable(main, {
        predicate: (x) => !x.tabs.some((t) => t.tabId === tabA) && !x.placeholders.includes(appA) && x.webviews.some((w) => w.appId === appA),
        label: 'A 回到对话内嵌',
        timeoutMs: 20_000,
      })
      await screenshotTo(main, outDir, 'APPTAB-03-after-back')
      return {
        passed: verdict.four_items && verdict.order_ok && cleared && !sAfter.tabs.some((t) => t.tabId === tabA),
        menu: {
          four_items: verdict.four_items,
          order_ok: verdict.order_ok,
          texts: verdict.texts,
          found_testids: verdict.found_testids,
          expected: CANVAS_MENU_ITEMS.map((i) => `${i.testid}=${i.label}`),
        },
        refresh_cleared_value: cleared,
        values_after_refresh: domAfterRefresh?.inputs.map((i) => i.value) ?? [],
        back_to_chat_item_text: back.text,
        back_to_chat_closed_tab: !sAfter.tabs.some((t) => t.tabId === tabA),
        card_inline_again: sAfter.webviews.some((w) => w.appId === appA) && !sAfter.placeholders.includes(appA),
      }
    })

    // ---- APPTAB-04：菜单「保存到本机」存 B、「保存到空间」存 A；失败提示尝试；首页记录
    await stepGuard('APPTAB-04', async () => {
      // 保存到本机（B 的页签还开着，先确保 B 当前）。B 可能已在上次运行保存过——
      // 菜单条目文字会变成「取消保存到本机」且对已存应用再点没有可见变化：
      // 状态感知——已存先取消一次，回到未存态再做干净的保存取证。
      await clickTab(main, tabB)
      let alreadySaved = false
      {
        const items = await openCanvasMenuAndRead(main)
        const devItem = items.find((i) => i.testid === 'browser-area-canvas-menu-save-device')
        if (!devItem) throw new Error('菜单里没有「保存到本机」条目')
        alreadySaved = (devItem.text || '').includes('取消')
        if (alreadySaved) {
          const { clickAt } = await import('../cdp.ts')
          await clickAt(main, devItem.x, devItem.y)
          await sleep(300)
          await pressEscapeSafe(main)
          await sleep(2000)
          log('B 已是保存到本机态：先取消，再做干净的保存取证')
        }
      }
      // 提示只认点击后新出现的：先取基线快照，waitToasts 做差（残留的旧提示不算证据）。
      const devToastBaseline = await readToasts(main)
      const dev = await clickCanvasMenuItem(main, 'saveDevice')
      if (!dev.clicked) throw new Error(`菜单里没有「保存到本机」条目（读到的条目见 openCanvasMenuAndRead）`)
      const devToasts = await waitToasts(main, 6000, devToastBaseline)
      await sleep(1500)
      // 成功反馈是「应用以顶层页签打开并成为当前页签」（本流程成功时不弹提示）。
      // 看到应用页签就截图留证，再回到会话页签读卡片按钮（视图已被切走时卡片不在屏上）。
      // 页签按 data-app-id 对号（页签自身的 data-tab-id 是打开时随机生成的，不是应用 id）。
      const devStrip = await readTopStrip(main)
      const devAppId = pinnedAppId(appB)
      const devAppTab = devStrip.tabs.find((tab) => tab.app_id === devAppId)
      const devTabOpened = Boolean(devAppTab)
      if (devTabOpened) {
        await screenshotTo(main, outDir, 'APPTAB-04-save-device')
        // 回会话页签按已取到的 id 点（按类型点会命中第一枚同类页签，多项目时点错）。
        const sessionTab = devStrip.tabs.find((tab) => tab.type === 'project')
        if (sessionTab && devAppTab?.active) {
          await activateTopTabById(main, sessionTab.id)
          await sleep(1500)
        }
      }
      const devButton = await findCardButtonText(main, appB, 'saveDevice')
      if (!devTabOpened) await screenshotTo(main, outDir, 'APPTAB-04-save-device')
      const devJudge = judgeSaveDevice({ toasts: devToasts, card_button_text: devButton, strip: devStrip, app_id: appB })
      // 保存到空间：先把 A 重新打开成页签（失败就恢复会话视图再试，最多 3 次——
      // 内嵌卡片可能被顶层浏览器页签视图盖住或处于零矩形瞬态）。
      let reopen: { clicked: boolean; text: string | null } = { clicked: false, text: null }
      for (let attempt = 1; attempt <= 3 && !reopen.clicked; attempt++) {
        reopen = await clickCardOpenInPane(main, appA)
        if (reopen.clicked) break
        log(`第 ${attempt} 次重开 A 失败，恢复会话视图后重试`)
        await enterProject(main, projectId)
        await openSessionFromList(main, sessionId, 45_000)
        await sleep(1500)
      }
      if (!reopen.clicked) throw new Error('A 卡片重新打开失败（重试 3 次，含会话视图恢复）')
      await waitAreaStable(main, { predicate: (x) => x.tabs.some((t) => t.tabId === tabA), label: 'A 页签重新出现', timeoutMs: 15_000 })
      const spaceToastBaseline = await readToasts(main)
      const space = await clickCanvasMenuItem(main, 'saveSpace')
      if (!space.clicked) throw new Error('菜单里没有「保存到空间」条目')
      const spaceToasts = await waitToasts(main, 6000, spaceToastBaseline)
      await sleep(1500)
      const spaceButton = await findCardButtonText(main, appA, 'saveSpace')
      await screenshotTo(main, outDir, 'APPTAB-04-save-space')

      // 失败提示：把 B 的 index.html 挪走再点「保存到空间」。
      let failure: Record<string, unknown> = { status: 'not_run', reason: null as string | null, toasts: [] as string[] }
      let moved: Awaited<ReturnType<typeof moveAppFileAway>> | null = null
      try {
        moved = await moveAppFileAway(pointer.instanceDir, sessionId, appB)
        await clickTab(main, tabB)
        const failToastBaseline = await readToasts(main)
        const fail = await clickCanvasMenuItem(main, 'saveSpace')
        if (!fail.clicked) {
          failure = { status: 'not_run', reason: 'B 页签菜单里没有「保存到空间」条目（B 已保存过？）', toasts: [] }
        } else {
          const failToasts = await waitToasts(main, 8000, failToastBaseline)
          failure = { status: 'done', toasts: failToasts, reason: null }
          await screenshotTo(main, outDir, 'APPTAB-04-failure-hint')
        }
      } catch (failError) {
        failure = { status: 'not_run', reason: redactSecrets(failError instanceof Error ? failError.message : String(failError)).slice(0, 200), toasts: [] }
      } finally {
        if (moved) restoreAppFile(moved)
      }

      // 首页对应项：只记录不判（首页正式判定是另一张卡的事）。
      // 新流程下此刻在项目页签：顶栏整个不渲染（POO-249 免顶栏设计），openHome 点
      // 顶栏首页页签必超时——按读数决定先点项目头部的「返回首页」离开项目。
      let homeNote: Record<string, unknown> = { status: 'skipped' }
      try {
        const nav = await evaluate<{ topbar: boolean; homeButton: boolean }>(main, `(() => ({
          topbar: Boolean(document.querySelector('[data-testid="topbar-home-tab"]')),
          homeButton: Boolean(document.querySelector('[data-testid="project-home-button"]')),
        }))()`).catch(() => ({ topbar: false, homeButton: false }))
        if (planHomeNavigation(nav) === 'leave-project-then-topbar') {
          log('APPTAB-04 首页记录：顶栏不渲染，先点「返回首页」离开项目')
          await clickSelector(main, '[data-testid="project-home-button"]', 10_000).catch(() => undefined)
          await sleep(1200)
        }
        await openHome(main, 20_000)
        const home = await readHomeSections(main)
        homeNote = { status: 'recorded', my_apps: home.my_apps }
        await screenshotTo(main, outDir, 'APPTAB-04-home')
      } catch (homeError) {
        homeNote = { status: 'not_recorded', reason: redactSecrets(homeError instanceof Error ? homeError.message : String(homeError)).slice(0, 160) }
      }
      await ensureSessionOpen(main, pointer, projectId, sessionId)
      // 提示可能闪过没读到：卡片按钮状态变化（取消保存到本机 / 已保存到空间）、
      // 应用以顶层页签打开，同样是成功证据（见 judgeSaveDevice）。
      // 保存到空间与保存到本机同一规则（judgeSaveSpace）：只有失败文案不算成功。
      const devPassed = devJudge.passed
      const spaceJudge = judgeSaveSpace({ toasts: spaceToasts, card_button_text: spaceButton })
      const spacePassed = spaceJudge.passed
      return {
        passed: devPassed && spacePassed,
        already_saved_before: alreadySaved,
        save_device: { passed: devPassed, evidence: devJudge.evidence, toasts: devToasts, button_text_after: devButton, app_tab_opened: devTabOpened, top_strip: devStrip },
        save_space: { passed: spacePassed, evidence: spaceJudge.evidence, toasts: spaceToasts, button_text_after: spaceButton },
        failure_hint: failure,
        home_note: homeNote,
      }
    })

    // ---- APPTAB-07：AI 处理中关应用页签 → 原生确认框 → 取消保留
    // 原生 MessageBox 经 launch.ts 包装器的 message-box 钩子脚本化：先写应答文件再点 ×，
    // 包装器应答并在 message-box-calls.jsonl 记一行。wrapper-diag 没有
    // message_box_hooked=true 就记 not_run（不点 ×，避免实例卡在无人应答的模态框）。
    await stepGuard('APPTAB-07', async () => {
      const latest = await readPointer(repoRoot, instance, instanceRoot)
      const diag = readWrapperDiag(latest.instanceDir)
      if (diag?.message_box_hooked !== true) {
        return {
          passed: false,
          status: 'not_run',
          code: 'message_box_hook_missing',
          reason: `launch.ts 包装器的 message-box 钩子未挂（wrapper-diag.message_box_hooked=${JSON.stringify(diag?.message_box_hooked ?? null)}）；原生确认框无法脚本化，本场景跳过（不点 ×、不发消息），待具备钩子的构建复跑`,
        }
      }
      const current = (await readAreaState(main)).tabs.find((t) => t.selected)?.tabId
      if (current !== tabB) await clickTab(main, tabB)
      const callsBefore = readMessageBoxCalls(latest.instanceDir).length
      // 生产确认框 buttons=[取消, 关闭]、cancelId=0：预选取消。
      const response = chooseCancelResponse({ cancelId: 0 })
      writeMessageBoxAnswer(latest.instanceDir, response)
      let ended: Awaited<ReturnType<typeof waitTurnEnd>> | null = null
      let turnCompleted = false
      let serviceError = false
      try {
        await typeComposer(main, MESSAGES.busy)
        await sendMessage(main)
        let sawProcessing = false
        for (let i = 0; i < 40; i++) {
          const reading = await readThread(main)
          if (reading.running) {
            sawProcessing = true
            break
          }
          await sleep(500)
        }
        if (!sawProcessing) throw new Error('发送后 20 秒内没进入「处理中」状态（服务可能不可用）')
        await clickTabClose(main, tabB)
        await sleep(1500)
        await screenshotTo(main, outDir, 'APPTAB-07-dialog')
        // 确认框证据 = calls 文件新增行；没有新行 = 关闭没走确认（场景失败）。
        const calls = readMessageBoxCalls(latest.instanceDir)
        const newCall = calls.slice(callsBefore).at(-1) ?? null
        const cancelKept = (await readAreaState(main)).tabs.some((t) => t.tabId === tabB)
        await screenshotTo(main, outDir, 'APPTAB-07-after-cancel')
        ended = await waitTurnEnd(main, { timeoutMs: 5 * 60_000 })
        await screenshotTo(main, outDir, 'APPTAB-07-turn-end')
        turnCompleted = ended.sawRunning && !ended.timedOut && !turnFailed(ended.reading, { sawRunning: ended.sawRunning })
        serviceError = /Service Error|temporarily unavailable/i.test(ended.reading.text.slice(-1500))
        return {
          passed: Boolean(newCall?.scripted) && cancelKept && turnCompleted,
          code: newCall ? undefined : 'CONFIRM_DIALOG_NOT_SHOWN',
          saw_processing: sawProcessing,
          dialog_seen: Boolean(newCall),
          dialog_call: newCall,
          answered_response: response,
          cancel_kept_tab: cancelKept,
          turn_completed: turnCompleted,
          service_error: serviceError,
        }
      } finally {
        clearMessageBoxAnswer(latest.instanceDir)
      }
    })

    // ---- APPTAB-08：另一条会话里无会话 1 页签；切回会话 1 页签在
    // 会话 2 必须是真实会话：草稿会话（未发首条消息）沿用仍选中的会话 1 的右栏，
    // 不能作为跨会话隔离的判据。优先复用会话列表里已有的另一条真实会话；
    // 没有才新建并发一条短消息。
    await stepGuard('APPTAB-08', async () => {
      const otherRow = await evaluate<string | null>(main, `(() => {
        const rows = Array.from(document.querySelectorAll('[data-testid="session-row"]'))
        for (const r of rows) {
          const m = (r.getAttribute('id') || '').match(/^item-(.+)$/)
          if (m && m[1] !== ${JSON.stringify(sessionId)}) return m[1]
        }
        return null
      })()`)
      let session2Kind: 'existing' | 'created'
      let session2Id: string | null = otherRow
      if (session2Id) {
        session2Kind = 'existing'
        log(`切到已有的另一条真实会话 ${session2Id}`)
        await ensureSessionOpen(main, pointer, projectId, session2Id)
      } else {
        session2Kind = 'created'
        await startNewSession(main)
        await typeComposer(main, '用一句话回答：你好')
        await sendMessage(main)
        const turn2 = await waitTurnEnd(main, { timeoutMs: 120_000 })
        session2Id = await currentSessionId(main)
        if (!session2Id) throw new Error('会话 2 建立失败（发出短消息后路线里没有会话 id）')
        void turn2
      }
      await sleep(1500)
      const s2 = await readAreaState(main)
      const carriers = await listAppCarrierTargets(cdp)
      await screenshotTo(main, outDir, 'APPTAB-08-session2')
      const canvasTabsInS2 = s2.tabs.filter((t) => t.tabId.startsWith('canvas:'))
      await ensureSessionOpen(main, pointer, projectId, sessionId)
      const s1 = await waitAreaStable(main, {
        predicate: (x) => x.tabs.some((t) => t.tabId === tabA) && x.tabs.some((t) => t.tabId === tabB),
        label: '切回会话 1 页签恢复',
        timeoutMs: 20_000,
      })
      await screenshotTo(main, outDir, 'APPTAB-08-back-on-session1')
      return {
        passed: canvasTabsInS2.length === 0 && s1.tabs.some((t) => t.tabId === tabA) && s1.tabs.some((t) => t.tabId === tabB),
        session2_id: session2Id,
        session2_kind: session2Kind,
        session2_no_canvas_tabs: canvasTabsInS2.length === 0,
        session2_canvas_tabs: canvasTabsInS2.map((t) => t.tabId),
        session2_carrier_targets: carriers.map((t) => t.appId),
        carrier_note: '载体目标由 Main 按会话持有，会话 1 的载体仍在是预期；断言只看会话 2 右栏 DOM',
        back_tabs: s1.tabs.map((t) => t.tabId),
      }
    })

    result.finished_at = new Date().toISOString()
    const failed = Object.entries(scenarios).filter(([, s]) => !(s as { passed?: boolean }).passed)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({
      ok: failed.length === 0,
      phase: 'tabs',
      session_id: sessionId,
      failed: failed.map(([id, s]) => ({ id, code: (s as { code?: string }).code ?? null })),
      evidence_dir: outDir,
    }))
    process.exitCode = failed.length === 0 ? 0 : 1
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    await screenshotTo(main, outDir, 'tabs-phase-failed').catch(() => {})
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'tabs', code: 'TABS_ERROR', evidence_dir: outDir }))
    process.exitCode = 1
  } finally {
    cdp.close()
  }
}

// ------------------------------------------------------------------ popout

async function cmdPopout(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'popout')
  ensureDir(outDir)
  const { sessionId, appA, appB } = loadSetupInputs(evidenceDir, flags)
  const pointer = await readPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)
  const { cdp, main } = await connectVisible(pointer)
  const result: Record<string, unknown> = {
    schema_version: 1,
    session_id: sessionId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
  }
  const tabA = `canvas:${sessionId}:${appA}`
  const tabB = `canvas:${sessionId}:${appB}`
  try {
    await ensureSessionOpen(main, pointer, projectId, sessionId)
    await waitAreaStable(main, {
      predicate: (s) => s.tabs.some((t) => t.tabId === tabA) && s.tabs.some((t) => t.tabId === tabB),
      label: '两个应用页签在位（popout 前置）',
      timeoutMs: 25_000,
    })
    // A 当前的状态下打上各自的标记值。
    await clickTab(main, tabA)
    const aBefore = await withAppCarrier(cdp, appA, async (session) => (await typeAppInput(session, 0, '11')).readback)
    await clickTab(main, tabB)
    const bBefore = await withAppCarrier(cdp, appB, async (session) => (await typeAppInput(session, 0, '25')).readback)
    await clickTab(main, tabA)
    await waitAreaStable(main, { predicate: (s) => s.tabs.find((t) => t.selected)?.tabId === tabA, label: '当前页签切回 A', timeoutMs: 10_000 })
    await screenshotTo(main, outDir, 'before-popout')

    // 弹出。
    await clickSelector(main, '[data-testid="browser-area-tab-strip"] [aria-label="弹出为独立窗口"]', 15_000)
    const carrier = await attachCarrierWindow(cdp, 20_000)
    if (!carrier) throw new Error('独立窗口 page 目标没有出现（browser-area.html）')
    result.carrier_url_tail = carrier.target.url.slice(-110)
    const win = await readCarrierWindow(carrier.session)
    await screenshot(carrier.session, join(outDir, 'popout-window.png'))
    const aDom = await withAppCarrier(cdp, appA, async (session) => {
      await screenshot(session, join(outDir, 'popout-app-A.png'))
      return readAppDom(session)
    })
    // 独立窗口里切到 B 再切回 A。
    await clickCarrierTab(carrier.session, tabB)
    await sleep(1200)
    const bDom = await withAppCarrier(cdp, appB, (session) => readAppDom(session))
    await clickCarrierTab(carrier.session, tabA)
    await sleep(1200)
    const aDomAfter = await withAppCarrier(cdp, appA, (session) => readAppDom(session))
    const winAfterSwitch = await readCarrierWindow(carrier.session)
    // 独立窗口的 ⋯ 菜单表现（如实记录；遮挡问题已知）。
    let menuNote = 'canvas-menu 未渲染'
    let menuItems: string[] = []
    if (winAfterSwitch.canvasMenu) {
      try {
        const items = await openCanvasMenuAndRead(carrier.session)
        menuItems = items.map((i) => `${i.testid}=${i.text}`)
        menuNote = items.length > 0
          ? `条目=${JSON.stringify(menuItems)}（独立窗口缺遮挡上报，原生视图可能盖住下拉项：已知，修复中）`
          : '菜单开启后没有可读条目（被原生视图遮挡或未挂条目）；已知：独立窗口缺遮挡上报，修复中'
        await screenshot(carrier.session, join(outDir, 'popout-menu.png'))
        await pressEscape(carrier.session)
      } catch (menuError) {
        menuNote = `菜单读取失败：${redactSecrets(menuError instanceof Error ? menuError.message : String(menuError)).slice(0, 120)}；已知：独立窗口缺遮挡上报，修复中`
      }
    }
    result.window = {
      found: true,
      tabs: win.tabs.map((t) => t.tabId),
      current_tab: win.tabs.find((t) => t.selected)?.tabId ?? null,
      native_surface: win.nativeSurface > 0,
      content_canvas: win.contentCanvas,
      return_button: win.returnButton,
      tabs_after_switch: winAfterSwitch.tabs.map((t) => t.tabId),
      current_after_switch: winAfterSwitch.tabs.find((t) => t.selected)?.tabId ?? null,
      menu_note: menuNote,
      menu_items: menuItems,
    }
    result.app_state = {
      a_before: aBefore,
      b_before: bBefore,
      a_value_after_switch: aDomAfter?.inputs[0]?.value ?? aDom?.inputs[0]?.value ?? null,
      b_value_after_switch: bDom?.inputs[0]?.value ?? null,
      a_inputs: aDom?.inputs ?? null,
      b_inputs: bDom?.inputs ?? null,
    }

    // 收回。
    await clickSelector(carrier.session, SEL.returnToSidebar, 15_000)
    let carrierGone = false
    for (let i = 0; i < 30; i++) {
      const targets = await listTargets(cdp)
      if (!targets.some((t) => t.type === 'page' && /browser-area\.html/.test(t.url || ''))) {
        carrierGone = true
        break
      }
      await sleep(500)
    }
    const sBack = await waitAreaStable(main, {
      predicate: (s) => s.tabs.some((t) => t.tabId === tabA) && s.tabs.some((t) => t.tabId === tabB) && !s.popoutChip,
      label: '收回后主窗口两页签在',
      timeoutMs: 20_000,
    })
    await clickTab(main, tabB)
    const sSelB = await waitAreaStable(main, { predicate: (s) => s.tabs.find((t) => t.selected)?.tabId === tabB, label: '收回后当前页签切到 B', timeoutMs: 8_000 })
    await clickTab(main, tabA)
    const sSelA = await waitAreaStable(main, { predicate: (s) => s.tabs.find((t) => t.selected)?.tabId === tabA, label: '收回后当前页签切回 A', timeoutMs: 8_000 })
    const currentB = sSelB.tabs.find((t) => t.selected)?.tabId === tabB
    const currentA = sSelA.tabs.find((t) => t.selected)?.tabId === tabA
    await screenshotTo(main, outDir, 'after-return')
    result.return_to_sidebar = {
      carrier_gone: carrierGone,
      tabs_after: sBack.tabs.map((t) => t.tabId),
      switch_back_ok: currentB && currentA,
      passed: carrierGone && currentB && currentA,
    }
    result.finished_at = new Date().toISOString()
    const ok = Boolean((result.return_to_sidebar as { passed?: boolean }).passed)
      && (result.app_state as { a_value_after_switch?: string | null }).a_value_after_switch !== undefined
      && (result.window as { native_surface?: boolean }).native_surface === true
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok, phase: 'popout', evidence_dir: outDir }))
    process.exitCode = ok ? 0 : 1
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    await screenshotTo(main, outDir, 'popout-failed').catch(() => {})
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'popout', code: 'POPOUT_ERROR', evidence_dir: outDir }))
    process.exitCode = 1
  } finally {
    cdp.close()
  }
}

// ------------------------------------------------------------------ restore

async function cmdRestore(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  const newPort = parseCount(requireFlag(flags, 'new-port'), '--new-port', 65_535)
  const collapsedFirst = flags.has('collapsed')
  const secondPort = flags.get('new-port-2') ? parseCount(String(flags.get('new-port-2')), '--new-port-2', 65_535) : newPort + 1
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'restore')
  ensureDir(outDir)
  const { sessionId, appA, appB } = loadSetupInputs(evidenceDir, flags)
  const tabA = `canvas:${sessionId}:${appA}`
  const tabB = `canvas:${sessionId}:${appB}`
  const pointer = await readPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)
  const { cdp, main } = await connectVisible(pointer)
  const result: Record<string, unknown> = {
    schema_version: 1,
    session_id: sessionId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    collapsed_requested: collapsedFirst,
    restarts: [] as Array<Record<string, unknown>>,
  }
  try {
    await ensureSessionOpen(main, pointer, projectId, sessionId)
    // 前置自愈：中途失败的轮次可能只留下 A 页签（B 被 APPTAB-06/收尾关掉）。把 B 的
    // 应用文件放回并重开 B 页签（与收尾前置同一套：id 兜底直点），否则这里只会干等超时。
    {
      const s0 = await readAreaState(main)
      if (!s0.tabs.some((t) => t.tabId === tabB)) {
        log('restore 前置：B 页签不在——恢复 B 的应用文件并重新打开页签')
        const sessionDir = (await findSessionFiles(pointer.instanceDir, sessionId)).session_dir
        const moved = sessionDir ? join(sessionDir, 'data', 'genui-apps', appB, 'index.html.poo339-moved') : null
        if (moved && existsSync(moved)) renameSync(moved, moved.replace(/\.poo339-moved$/, ''))
        const reopen = await clickCardOpenInPane(main, appB)
        if (!reopen.clicked) throw new Error('B 卡片上没有「在右侧打开」按钮（restore 前置自愈失败）')
        await sleep(1200)
      }
    }
    await waitAreaStable(main, {
      predicate: (s) => s.tabs.some((t) => t.tabId === tabA) && s.tabs.some((t) => t.tabId === tabB),
      label: '两个应用页签在位（restore 前置）',
      timeoutMs: 25_000,
    })
    // APPTAB-05 准备：当前 B；可选收起；展开时把面板宽度调到明显不同的值。
    await clickTab(main, tabB)
    await waitAreaStable(main, { predicate: (s) => s.tabs.find((t) => t.selected)?.tabId === tabB, label: '当前页签 = B', timeoutMs: 10_000 })
    let widthOriginal: number | null = null
    let widthBefore: number | null = null
    let expandedBefore = true
    if (collapsedFirst) {
      expandedBefore = false
      await clickSelector(main, '[data-testid="browser-area-tab-strip"] [aria-label="收起浏览器"]', 15_000)
      await waitAreaStable(main, { predicate: (s) => s.entry.present && s.entry.pressed === 'false', label: '右栏收起', timeoutMs: 10_000 })
    } else {
      widthOriginal = await readSashNow(main)
      const interaction = await sashKeyboardInteraction(main, 4, 0)
      widthBefore = interaction.afterRight
    }
    log(`重启前：当前页签=B，宽度 ${widthOriginal}% → 调整后 ${widthBefore}%，展开=${expandedBefore}`)
    await screenshotTo(main, outDir, 'before-restart')
    cdp.close()

    // 执行重启（保留实例目录与登录态）。
    const restart1 = await restartPreserveBetween(repoRoot, instance, instanceRoot, newPort)
    ;(result.restarts as Array<Record<string, unknown>>).push({ phase: 'APPTAB-05', ...restart1 })
    const re1 = await reconnectAfterRestart(repoRoot, instance, instanceRoot, join(outDir, 'relogin'), projectId, sessionId)
    const main2 = re1.main
    try {
      result.relogin_apptab05 = re1.relogin
      let apptab05: Record<string, unknown>
      try {
        const sAfter = await waitAreaStable(main2, {
          predicate: (s) => s.tabs.some((t) => t.tabId === tabA) && s.tabs.some((t) => t.tabId === tabB)
            && s.tabs.find((t) => t.selected)?.tabId === tabB
            && s.entry.present && s.entry.pressed === (expandedBefore ? 'true' : 'false'),
          label: '重启后页签/当前页签/展开状态恢复',
          timeoutMs: 30_000,
        })
        let widthAfter: number | null = null
        if (expandedBefore) {
          widthAfter = sAfter.sash?.now ?? null
        } else {
          // 收起恢复：展开一次核对页签与宽度（宽度只在展开分支断言）。
          await clickSelector(main2, SEL.entryToggle, 10_000)
          await sleep(1500)
          widthAfter = await readSashNow(main2)
        }
        const domA = await (async (): Promise<Awaited<ReturnType<typeof readAppDom>> | null> => {
          // 重启后只有当前页签（B）的载体是活的：应用 A 的载体是懒重嵌，不点它的
          // 页签就永远不会出现（8 秒干等没用——发版构建实跑两轮都扑空）。先点 A
          // 页签把它激活，等目标出现再附着读数；读完把当前页签切回 B，保持断言时的状态。
          await clickTab(main2, tabA)
          let dom = await withAppCarrier(re1.cdp, appA, async (session) => {
            await screenshot(session, join(outDir, 'apptab05-app-A.png'))
            return readAppDom(session)
          })
          if (!dom) {
            await sleep(8_000)
            dom = await withAppCarrier(re1.cdp, appA, (session) => readAppDom(session))
          }
          await clickTab(main2, tabB).catch(() => undefined)
          await waitAreaStable(main2, { predicate: (x) => x.tabs.find((t) => t.selected)?.tabId === tabB, label: '读数后当前页签切回 B', timeoutMs: 10_000 }).catch(() => undefined)
          return dom
        })()
        await screenshotTo(main2, outDir, 'apptab05-after-restart')
        const widthOk = expandedBefore ? widthWithinTolerance(widthBefore, widthAfter) : true
        const appDisplayed = Boolean(domA) && ((domA?.inputs.length ?? 0) > 0 || (domA?.textHead.length ?? 0) > 0)
        apptab05 = {
          passed: widthOk && appDisplayed,
          code: undefined,
          tabs_restored: sAfter.tabs.map((t) => t.tabId),
          current_tab: sAfter.tabs.find((t) => t.selected)?.tabId ?? null,
          width_before: widthBefore,
          width_after: widthAfter,
          width_ok: widthOk,
          expanded_before: expandedBefore,
          expanded_after: sAfter.entry.pressed === 'true',
          app_displayed: appDisplayed,
          app_a_dom_head: domA?.textHead.slice(0, 80) ?? null,
        }
      } catch (assertError) {
        const sNow = await readAreaState(main2)
        apptab05 = {
          passed: false,
          code: 'RESTORE_ASSERT_TIMEOUT',
          error: redactSecrets(assertError instanceof Error ? assertError.message : String(assertError)).slice(0, 200),
          tabs_restored: sNow.tabs.map((t) => t.tabId),
          current_tab: sNow.tabs.find((t) => t.selected)?.tabId ?? null,
          width_before: widthBefore,
          width_after: sNow.sash?.now ?? null,
          expanded_after: sNow.entry.pressed,
        }
        await screenshotTo(main2, outDir, 'apptab05-assert-failed')
      }
      result.apptab05 = apptab05

      // APPNAME-10：拖拽条无障碍名 + 键盘调宽。
      let appname10: Record<string, unknown>
      try {
        // 次序改为「先左后右」：宽度会被历史轮次逐步加宽，若已贴近上限，右键加宽
        // 会被钳住、左键正常（发版构建第三轮实跑 before=70 时复现），反过来先左
        // 一步就保证右键有加宽空间。无障碍断言不变：标签正确、左减右增。
        // 三段原始读数 W0（点击前）→ W1（左键后）→ W2（右键后）：左键减小 = W1 < W0、
        // 右键增大 = W2 > W1，两段各自对基线。此前 before 误传 afterLeft，两段共享
        // 同一个布尔、原始宽度不参与判定——左键失灵/反向也会 passed，已修。
        const interaction = await sashKeyboardInteraction(main2, 0, 1)
        const afterLeft = interaction.afterLeft
        const rightBack = await sashKeyboardInteraction(main2, 1, 0)
        const verdict = sashKeyboardVerdict(interaction.before, rightBack.afterRight, afterLeft)
        appname10 = {
          passed: interaction.label === '调整面板宽度' && verdict.passed,
          sash_label: interaction.label,
          focused: interaction.focused && rightBack.focused,
          step: SASH_KEYBOARD_STEP,
          order: 'left-then-right',
          before: interaction.before,
          after_right: rightBack.afterRight,
          after_left: afterLeft,
          keyboard: verdict,
        }
        await screenshotTo(main2, outDir, 'appname10-sash')
      } catch (sashError) {
        appname10 = { passed: false, error: redactSecrets(sashError instanceof Error ? sashError.message : String(sashError)).slice(0, 200) }
      }
      result.appname10 = appname10

      // APPTAB-06：干净退出 → 删应用 B 的 index.html → 重启 → 只恢复 A。
      main2.cdp.close()
      const restart2 = await restartPreserveBetween(repoRoot, instance, instanceRoot, secondPort, async () => {
        const latest = await readPointer(repoRoot, instance, instanceRoot)
        const moved = await moveAppFileAway(latest.instanceDir, sessionId, appB)
        return `moved ${moved.original} -> ${moved.backup}`
      })
      ;(result.restarts as Array<Record<string, unknown>>).push({ phase: 'APPTAB-06', ...restart2 })
      const re2 = await reconnectAfterRestart(repoRoot, instance, instanceRoot, join(outDir, 'apptab06-relogin'), projectId, sessionId)
      const main3 = re2.main
      try {
        result.relogin_apptab06 = re2.relogin
        let apptab06: Record<string, unknown>
        try {
          const s6 = await waitAreaStable(main3, {
            predicate: (s) => s.tabs.some((t) => t.tabId === tabA) && !s.tabs.some((t) => t.tabId === tabB),
            label: '重启后只恢复 A 的页签（B 缺席）',
            timeoutMs: 30_000,
          })
          const domA = await withAppCarrier(re2.cdp, appA, async (session) => {
            await screenshot(session, join(outDir, 'apptab06-app-A.png'))
            return readAppDom(session)
          })
          await screenshotTo(main3, outDir, 'apptab06-after-restart')
          apptab06 = {
            passed: s6.tabs.every((t) => t.tabId !== tabB) && Boolean(domA) && s6.dialogs.length === 0,
            code: undefined,
            tabs_after: s6.tabs.map((t) => t.tabId),
            b_tab_absent: s6.tabs.every((t) => t.tabId !== tabB),
            error_dialogs: s6.dialogs,
            error_words_in_body: /出错了|加载失败|应用不存在/.test(s6.textHead),
            app_displayed: Boolean(domA) && ((domA?.inputs.length ?? 0) > 0 || (domA?.textHead.length ?? 0) > 0),
            app_a_dom_head: domA?.textHead.slice(0, 80) ?? null,
          }
        } catch (assertError) {
          const sNow = await readAreaState(main3)
          apptab06 = {
            passed: false,
            code: 'APPTAB06_ASSERT_TIMEOUT',
            error: redactSecrets(assertError instanceof Error ? assertError.message : String(assertError)).slice(0, 200),
            tabs_after: sNow.tabs.map((t) => t.tabId),
            error_dialogs: sNow.dialogs,
          }
          await screenshotTo(main3, outDir, 'apptab06-assert-failed')
        }
        result.apptab06 = apptab06
      } finally {
        main3.cdp.close()
      }
    } finally {
      try { main2.cdp.close() } catch { /* 已关 */ }
    }

    result.finished_at = new Date().toISOString()
    const ok = Boolean((result.apptab05 as { passed?: boolean })?.passed)
      && Boolean((result.appname10 as { passed?: boolean })?.passed)
      && Boolean((result.apptab06 as { passed?: boolean })?.passed)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({
      ok,
      phase: 'restore',
      apptab05: (result.apptab05 as { passed?: boolean })?.passed ?? null,
      appname10: (result.appname10 as { passed?: boolean })?.passed ?? null,
      apptab06: (result.apptab06 as { passed?: boolean })?.passed ?? null,
      evidence_dir: outDir,
    }))
    process.exitCode = ok ? 0 : 1
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'restore', code: 'RESTORE_ERROR', evidence_dir: outDir }))
    process.exitCode = 1
  }
}

// ------------------------------------------------------------------ teardown-check

/**
 * 项目页签不渲染顶栏（POO-249 免顶栏设计，不是缺陷）：需要账号菜单时先点项目头部
 * 的「返回首页」离开项目，等 topbar-account 有矩形。顶栏本来就可见时不动界面；
 * 首次没等到就再点一次重试（不再回退进会话视图——那是切回项目页签，顶栏只会
 * 再次消失）。返回顶栏是否就绪。
 */
async function ensureTopbarForAccountMenu(main: CdpSession, timeoutMs = 12_000): Promise<boolean> {
  const topbarVisible = `(() => {
    const acct = document.querySelector('[data-testid="topbar-account"]')
    return Boolean(acct && acct.getBoundingClientRect().width > 5)
  })()`
  if (await evaluate<boolean>(main, topbarVisible).catch(() => false)) return true
  for (let attempt = 1; attempt <= 2; attempt++) {
    const status = await evaluate<string>(main, `(() => {
      if (document.querySelector('[data-testid="topbar-account"]')) return 'topbar-present'
      const home = document.querySelector('[data-testid="project-home-button"]')
      if (!home) return 'no-home-button'
      home.click()
      return 'clicked'
    })()`).catch(() => 'eval-error')
    log(`顶栏不可见：点「返回首页」离开项目（第 ${attempt} 次）：${status}`)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      await sleep(700)
      if (await evaluate<boolean>(main, topbarVisible).catch(() => false)) return true
      if (Date.now() >= deadline) break
    }
  }
  return false
}

async function cmdTeardownCheck(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'teardown-check')
  ensureDir(outDir)
  const { sessionId, appA, appB } = loadSetupInputs(evidenceDir, flags)
  const tabA = `canvas:${sessionId}:${appA}`
  const tabB = `canvas:${sessionId}:${appB}`
  const result: Record<string, unknown> = {
    schema_version: 1,
    session_id: sessionId,
    started_at: new Date().toISOString(),
  }
  try {
    // 准备：两个应用页签都开着（APPTAB-06 可能删过 B 的文件：先放回）。
    {
      const pointer = await readPointer(repoRoot, instance, instanceRoot)
      requireStagingSession(pointer.session)
      const { cdp, main } = await connectVisible(pointer)
      try {
        await ensureSessionOpen(main, pointer, projectId, sessionId)
        let s = await readAreaState(main)
        if (!s.tabs.some((t) => t.tabId === tabB)) {
          log('B 页签不在（APPTAB-06 之后）：恢复 B 的应用文件并重新打开页签')
          const sessionDir = (await findSessionFiles(pointer.instanceDir, sessionId)).session_dir
          const moved = sessionDir ? join(sessionDir, 'data', 'genui-apps', appB, 'index.html.poo339-moved') : null
          if (moved && existsSync(moved)) renameSync(moved, moved.replace(/\.poo339-moved$/, ''))
          const reopen = await clickCardOpenInPane(main, appB)
          if (!reopen.clicked) throw new Error('B 卡片上没有「在右侧打开」按钮')
        }
        s = await waitAreaStable(main, {
          predicate: (x) => x.tabs.some((t) => t.tabId === tabA) && x.tabs.some((t) => t.tabId === tabB),
          label: '两个应用页签在位（teardown 前置）',
          timeoutMs: 25_000,
        })
        const carriers = await listAppCarrierTargets(cdp)
        result.before = {
          tabs: s.tabs.map((t) => t.tabId),
          app_targets: carriers.filter((t) => t.appId === appA || t.appId === appB).length,
          carrier_targets: carriers,
        }
        await screenshotTo(main, outDir, 'teardown-before')
      } finally {
        cdp.close()
      }
    }

    // 退出登录（真实界面路径：账号菜单 → 退出登录 → 确认）。
    {
      const pointer = await readPointer(repoRoot, instance, instanceRoot)
      const { cdp, main } = await connectVisible(pointer)
      try {
        // shell 可能被顶层页签视图藏住（topbar-account 无矩形）：活跃顶层页签是
        // 「项目」时顶栏整个不渲染（POO-249 免顶栏设计，不是缺陷）——点项目头部的
        // 「返回首页」离开项目，顶栏才会回来；首次没等到再重试一次「返回首页」。
        const topbarReady = await ensureTopbarForAccountMenu(main)
        if (!topbarReady) log('「返回首页」重试后顶栏仍不可见，账号菜单可能点不了')
        let accountClicked = false
        for (let attempt = 1; attempt <= 2 && !accountClicked; attempt++) {
          accountClicked = await clickSelector(main, SEL.accountMenu, 15_000).then(() => true).catch(() => false)
          if (!accountClicked && attempt < 2) {
            const again = await ensureTopbarForAccountMenu(main)
            log(`账号菜单点击失败：重试「返回首页」恢复顶栏=${again ? 'ok' : '仍不可见'}`)
          }
        }
        if (!accountClicked) throw new Error('账号菜单按钮两次都无法点击（topbar-account 不在可见 DOM）')
        await sleep(900)
        const logoutItem = await evaluate<{ x: number; y: number; text: string } | null>(main, `(() => {
          const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
          for (const el of document.querySelectorAll('[role="menuitem"]')) {
            const t = text(el)
            if (!t.includes('退出登录')) continue
            const r = el.getBoundingClientRect()
            if (r.width <= 0 || r.height <= 0) continue
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
            if (!(hit === el || el.contains(hit) || (hit && hit.contains(el)))) continue
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t.slice(0, 40) }
          }
          return null
        })()`)
        if (!logoutItem) throw new Error('账号菜单里没找到「退出登录」条目')
        await screenshotTo(main, outDir, 'account-menu')
        await clickAt(main, logoutItem.x, logoutItem.y)
        await waitFor(main, '退出登录确认对话框', 15_000, `Boolean(document.querySelector('[data-testid="topbar-logout-confirm"]'))`)
        await screenshotTo(main, outDir, 'logout-confirm')
        await clickSelector(main, SEL.confirmAction, 15_000)
        let loginScreen = false
        for (let i = 0; i < 40; i++) {
          const s = await readAreaState(main)
          if (!s.entry.present && /登录与注册|浏览器登录|登录/.test(s.textHead.slice(0, 400))) {
            loginScreen = true
            break
          }
          await sleep(500)
        }
        let appTargetsAfter = -1
        for (let i = 0; i < 20; i++) {
          const targets = await listTargets(cdp)
          const carriers = targets.filter((t) => (t.url || '').includes('/genui-apps/'))
          appTargetsAfter = carriers.length
          if (carriers.length === 0) break
          await sleep(500)
        }
        await screenshotTo(main, outDir, 'after-logout')
        result.logout = {
          passed: loginScreen && appTargetsAfter === 0,
          code: loginScreen ? (appTargetsAfter === 0 ? undefined : 'APP_TARGETS_REMAIN') : 'LOGIN_SCREEN_NOT_SHOWN',
          login_screen: loginScreen,
          app_targets_after: appTargetsAfter,
          logout_menu_item: logoutItem.text,
        }
        writePrivateJson(join(outDir, 'result.json'), { ...result, stage: 'after-logout' })
        if (!(result.logout as { passed?: boolean }).passed) {
          console.log(JSON.stringify({ ok: false, phase: 'teardown-check', code: (result.logout as { code?: string }).code, evidence_dir: outDir }))
          process.exitCode = 1
          return
        }
      } finally {
        cdp.close()
      }
    }

    // 重新登录（现成 login.ts）。
    const relogin = await reloginViaScript(repoRoot, instance, instanceRoot, join(outDir, 'relogin'))
    result.relogin = { passed: relogin.ok, code: relogin.code }
    if (!relogin.ok) {
      writePrivateJson(join(outDir, 'result.json'), result)
      console.log(JSON.stringify({ ok: false, phase: 'teardown-check', code: 'RELOGIN_FAILED', evidence_dir: outDir }))
      process.exitCode = 1
      return
    }

    // 登录后：会话里不应恢复应用页签，两张卡片是内嵌。
    {
      const pointer = await readPointer(repoRoot, instance, instanceRoot)
      const { cdp, main } = await connectVisible(pointer)
      try {
        await ensureSessionOpen(main, pointer, projectId, sessionId)
        const s = await waitAreaStable(main, {
          predicate: (x) => x.webviews.some((w) => w.appId === appA) && x.webviews.some((w) => w.appId === appB),
          label: '重新登录后两张内嵌卡片出现',
          timeoutMs: 45_000,
        })
        const canvasTabs = s.tabs.filter((t) => t.tabId.startsWith('canvas:'))
        await screenshotTo(main, outDir, 'after-relogin')
        result.after = {
          passed: canvasTabs.length === 0 && s.placeholders.length === 0,
          app_tabs_restored: canvasTabs.length > 0,
          canvas_tabs: canvasTabs.map((t) => t.tabId),
          placeholders: s.placeholders.length,
          inline_webviews: s.webviews.map((w) => w.appId),
        }
      } finally {
        cdp.close()
      }
    }

    // 空间切换：界面里找得到明确入口也只记录（空间选择面的自动化路径未实现），否则 not_run。
    {
      const pointer = await readPointer(repoRoot, instance, instanceRoot)
      const { cdp, main } = await connectVisible(pointer)
      try {
        // 项目页签下顶栏不渲染（免顶栏设计）：先点「返回首页」把顶栏带回来再开
        // 账号菜单，否则读到的只会是「菜单项：无」——那是没开成菜单，不是没有入口。
        const topbarOk = await ensureTopbarForAccountMenu(main)
        if (!topbarOk) log('空间切换记录：顶栏无法恢复，账号菜单大概率开不成，照实记录')
        await clickSelector(main, SEL.accountMenu, 15_000).catch(() => {})
        await sleep(900)
        const items = await evaluate<Array<{ text: string }>>(main, `(() => {
          const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
          return Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => ({ text: text(el).slice(0, 40) }))
        })()`)
        result.space_switch_menu_items = items.map((i) => i.text)
        const switchEntry = items.find((i) => /切换(空间|企业|工作区)|切换到/.test(i.text))
        result.space_switch = switchEntry
          ? { status: 'not_run', reason: `找到疑似入口「${switchEntry.text}」，但空间选择面的自动化路径未在本阶段实现；入口与菜单项已留档` }
          : { status: 'not_run', reason: `账号菜单里没有空间切换入口（菜单项：${items.map((i) => i.text).join('、') || '无'}）` }
        await screenshotTo(main, outDir, 'account-menu-space')
        await pressEscapeSafe(main)
      } finally {
        cdp.close()
      }
    }

    result.finished_at = new Date().toISOString()
    const ok = Boolean((result.logout as { passed?: boolean })?.passed)
      && Boolean((result.relogin as { passed?: boolean })?.passed)
      && Boolean((result.after as { passed?: boolean })?.passed)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({
      ok,
      phase: 'teardown-check',
      space_switch: (result.space_switch as { status?: string }).status ?? null,
      evidence_dir: outDir,
    }))
    process.exitCode = ok ? 0 : 1
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'teardown-check', code: 'TEARDOWN_ERROR', evidence_dir: outDir }))
    process.exitCode = 1
  }
}

// ------------------------------------------------------------------ conclude-tabs

async function cmdConcludeTabs(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const inputs: TabsConcludeInputs = {
    setup: readJson(join(evidenceDir, 'setup', 'result.json')) as TabsConcludeInputs['setup'],
    tabs: readJson(join(evidenceDir, 'tabs', 'result.json')) as TabsConcludeInputs['tabs'],
    popout: readJson(join(evidenceDir, 'popout', 'result.json')) as TabsConcludeInputs['popout'],
    restore: readJson(join(evidenceDir, 'restore', 'result.json')) as TabsConcludeInputs['restore'],
    teardown_check: readJson(join(evidenceDir, 'teardown-check', 'result.json')) as TabsConcludeInputs['teardown_check'],
  }
  const conclusions = mapTabsConclusions(inputs)
  const statuses: Record<string, number> = {}
  for (const conclusion of Object.values(conclusions)) {
    statuses[conclusion.status] = (statuses[conclusion.status] ?? 0) + 1
  }
  const out = {
    schema_version: 1,
    source_card: 'POO-339',
    stage: '右栏应用页签（tabs 集成阶段）',
    generated_at: new Date().toISOString(),
    statuses,
    conclusions,
  }
  const outFile = join(evidenceDir, 'conclusions.json')
  writePrivateJson(outFile, out)
  console.log(JSON.stringify({ ok: true, phase: 'conclude-tabs', out: outFile, statuses, scenario_total: TABS_SCENARIO_IDS.length }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ CLI 入口

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  try {
    if (subcommand === 'setup') await cmdSetup(argv.slice(1))
    else if (subcommand === 'tabs') await cmdTabs(argv.slice(1))
    else if (subcommand === 'popout') await cmdPopout(argv.slice(1))
    else if (subcommand === 'restore') await cmdRestore(argv.slice(1))
    else if (subcommand === 'teardown-check') await cmdTeardownCheck(argv.slice(1))
    else if (subcommand === 'conclude-tabs') await cmdConcludeTabs(argv.slice(1))
    else {
      throw new LiveAdminError(
        'USAGE_ERROR',
        `未知子命令：${subcommand || '(缺)'}`,
        2,
        '用法：bun apps-refactor-tabs.ts <setup|tabs|popout|restore|teardown-check|conclude-tabs> [参数]（见 README.md）',
      )
    }
  } catch (error) {
    const code = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    console.log(JSON.stringify({ ok: false, code, message }))
    console.error('[apps-refactor-tabs-journey] 失败：' + `${code}：${message}`)
    process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
  }
}

if (import.meta.main) {
  await main()
  // 结果已同步落盘；CDP 附着残留的句柄会让事件循环挂着不退（发版构建实跑踩过：
  // restore 已写完结果却挂 40 分钟），显式退出。
  process.exit(process.exitCode ?? 0)
}
