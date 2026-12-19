// POO-338 浏览器登录 journey：把已启动的隔离客户端从登录卡用「浏览器登录」推进到主页。
// 与 login.ts 同一模式：面向已启动实例（先 launch.ts），CDP 附着主窗口真实点击，
// fake-admin 的裁决由控制端点 decide 扮演（真实浏览器打开的 authorize 页只是旁证）。
// 场景：
//   approve       → 点开始 → decide approve → 登录完成落在主页/空间选择
//   deny          → 点开始 → decide deny → 登录卡回到开始态并显示拒绝文案
//   cancel        → 点开始 → 点取消 → 回到开始态且复制链接消失（授权链接已清）
//   init-disabled → 点开始 → init 403 → 按钮变禁用并显示「暂不可用」文案（不开新 flow）
//   flag-off      → 部署开关关（POLO_FAKE_BROWSER_LOGIN=off）：按钮禁用加不可用
//                   文案，无密码表单——「默认关」契约的端到端面
//   lang          → 点开始 → flow 的 lang 与页面语言映射一致，链接含 lang
// 用法（launch 先起实例，POLO_FAKE_BROWSER_LOGIN 决定 fake-admin 模式）：
//   bun apps/electron/e2e/live-admin/launch.ts --fake-admin --instance 931   # 缺省即 on
//   bun apps/electron/e2e/live-admin/browser-login.ts --instance 931 --evidence-dir <目录> --scenario approve

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CdpClient,
  attachMainWindow,
  clickSelector,
  evaluate,
  fetchBrowserWsUrl,
  redactSecrets,
  screenshot,
  sleep,
  waitFor,
  type CdpSession,
} from './cdp.ts'
import {
  assertOutsideRepo,
  commandLineOf,
  resolveInstanceDir,
  LiveAdminError,
  stderrTail,
  type SessionInfo,
} from './launch.ts'
import { passThroughPreScreens } from './login.ts'
import { decide, fakeAdminOrigin, pendingFlowIds, waitForPendingFlow, type PendingFlow } from './browser-login-driver.ts'

const SELECTORS = {
  loginStep: '[data-testid="admin-login-step"]',
  browserStart: '[data-testid="admin-browser-login-start"]',
  browserWaiting: '[data-testid="admin-browser-login-waiting"]',
  browserCopyLink: '[data-testid="admin-browser-login-copy-link"]',
  browserCancel: '[data-testid="admin-browser-login-cancel"]',
  errorAlert: '[data-testid="admin-login-step"] [role="alert"]',
  // POO-430 Fix-B：home-apps-title 在 loading/失败相位被相位面抑制（U5），
  // 「已登录落点」判定改用始终渲染的首页根节点 home-apps-hub（相位无关）。
  homeHub: '[data-testid="home-apps-hub"]',
  spaceSelectScreen: '[data-testid="product-space-select-screen"]',
} as const

/** POO-401 规则 01：密码表单是删除项——任何场景都不允许它回到屏上。 */
const PASSWORD_FORM_SELECTOR = '[data-testid="admin-password-login-form"]'

// 拒绝/禁用文案的中英锚（locale 文件 onboarding.adminLogin.browserLogin.*；
// POO-401 文案改版后的锚）。
const DENIED_PATTERN = 'declined in the browser|拒绝了本次登录'
const DISABLED_PATTERN = 'Browser sign-in is currently unavailable|浏览器登录暂不可用'
/** 简体开始按钮文案的判别片段：页面语言映射（zh-Hans → zh，其余 → en）。 */
const ZH_START_TEXT = '浏览器'

export type BrowserLoginScenario = 'approve' | 'deny' | 'cancel' | 'init-disabled' | 'flag-off' | 'lang'

export interface BrowserLoginResult {
  ok: boolean
  scenario: BrowserLoginScenario
  screen?: 'home' | 'space-select' | 'other'
  loggedIn?: boolean
  alertText?: string
  screenshots: string[]
  code?: string
  message?: string
  hint?: string
  stderrTail?: string
}

async function shoot(session: CdpSession, evidenceDir: string, name: string, shots: string[]): Promise<string> {
  const file = join(evidenceDir, `${name}.png`)
  try {
    await screenshot(session, file)
  } catch { /* 截图失败不挡流程 */ }
  shots.push(file)
  return file
}

async function alertText(session: CdpSession): Promise<string> {
  return evaluate<string>(
    session,
    `(() => { const el = document.querySelector(${JSON.stringify(SELECTORS.errorAlert)}); return el ? (el.textContent ?? '').trim() : '' })()`,
  ).catch(() => '')
}

export async function runBrowserLogin(
  main: CdpSession,
  scenario: BrowserLoginScenario,
  options: { evidenceDir: string; fakeAdminOrigin: string; clientStderrPath?: string },
): Promise<BrowserLoginResult> {
  const shots: string[] = []
  const stderrTailNow = (): string => (options.clientStderrPath ? stderrTail(options.clientStderrPath) ?? '' : '')

  // 已在主页就不必登录（幂等入口）。
  const already = await evaluate<boolean>(
    main,
    `Boolean(document.querySelector(${JSON.stringify(SELECTORS.homeHub)}) || document.querySelector(${JSON.stringify(SELECTORS.spaceSelectScreen)}))`,
  ).catch(() => false)
  if (already && scenario === 'approve') {
    return { ok: true, scenario, screen: 'home', loggedIn: true, screenshots: shots }
  }

  await passThroughPreScreens(main)
  try {
    await waitFor(main, '登录卡片 admin-login-step', 30000, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.loginStep)}))`, 400)
  } catch {
    await shoot(main, options.evidenceDir, 'browser-login-card-not-reached', shots)
    return { ok: false, scenario, code: 'LOGIN_CARD_NOT_REACHED', message: '30 秒内登录卡片没有出现', screenshots: shots, stderrTail: stderrTailNow() }
  }

  if (scenario === 'flag-off') {
    // 开关关：按钮禁用 + 不可用文案在错误区；密码表单永不出现（POO-401 规则 05）。
    try {
      await waitFor(main, '禁用按钮与不可用文案', 20000, `(() => {
        const start = document.querySelector(${JSON.stringify(SELECTORS.browserStart)});
        const form = document.querySelector(${JSON.stringify(PASSWORD_FORM_SELECTOR)});
        const alert = document.querySelector(${JSON.stringify(SELECTORS.errorAlert)});
        const disabled = Boolean(start) && start.hasAttribute('disabled');
        const explains = Boolean(alert) && new RegExp(${JSON.stringify(DISABLED_PATTERN)}).test(alert.textContent ?? '');
        return disabled && explains && !form;
      })()`, 300)
    } catch {
      await shoot(main, options.evidenceDir, 'browser-login-flag-off-broken', shots)
      return { ok: false, scenario, code: 'FLAG_OFF_VIEW_WRONG', message: '开关关时按钮没有禁用、不可用文案缺失，或密码表单泄漏了', alertText: await alertText(main), screenshots: shots, stderrTail: stderrTailNow() }
    }
    await shoot(main, options.evidenceDir, 'browser-login-flag-off-disabled', shots)
    return { ok: true, scenario, alertText: await alertText(main), screenshots: shots }
  }

  // 断言右栏只有说明与按钮：大按钮可见、无协议勾选、无退出应用、无密码表单。
  const browserView = await evaluate<boolean>(
    main,
    `(() => {
      const card = document.querySelector(${JSON.stringify(SELECTORS.loginStep)});
      const start = document.querySelector(${JSON.stringify(SELECTORS.browserStart)});
      return Boolean(card) && Boolean(start)
        && !card.querySelector('[data-testid="admin-password-login-form"]')
        && !card.querySelector('[data-testid="admin-login-quit' + '-app"]')
        && !document.querySelector('${PASSWORD_FORM_SELECTOR}')
        && !document.querySelector('[data-testid="login-trust-consent"]');
    })()`,
  ).catch(() => false)
  if (!browserView) {
    await shoot(main, options.evidenceDir, 'browser-login-view-missing', shots)
    return { ok: false, scenario, code: 'BROWSER_VIEW_MISSING', message: '登录卡不是单按钮浏览器视图（按钮缺失或密码表单/协议/退出应用泄漏）', screenshots: shots, stderrTail: stderrTailNow() }
  }
  await shoot(main, options.evidenceDir, `browser-login-${scenario}-initial`, shots)

  const origin = options.fakeAdminOrigin

  // 语言判别的按钮文案在点击前读（POO-401 复查修复）：等待态下按钮不在 DOM
  // （BrowserLoginStep 条件渲染），点击后再读恒为空。
  const startButtonText = await evaluate<string>(
    main,
    `(() => { const el = document.querySelector(${JSON.stringify(SELECTORS.browserStart)}); return el ? (el.textContent ?? '').trim() : '' })()`,
  ).catch(() => '')
  // 点击前的 flow 基线：等待里只认这次点击新铸造的 flow（POO-401 复查修复）。
  const baselineFlowIds = await pendingFlowIds(origin).catch(() => new Set<string>())

  await clickSelector(main, SELECTORS.browserStart, 10000)

  if (scenario === 'init-disabled') {
    // init 被 403 拒：alert 出现「暂不可用」文案，按钮变禁用，等待块永不出现。
    try {
      const text = await waitFor<string>(main, '禁用文案 alert', 20000, `(() => {
        const el = document.querySelector(${JSON.stringify(SELECTORS.errorAlert)});
        const t = el ? (el.textContent ?? '').trim() : '';
        return (t && new RegExp(${JSON.stringify(DISABLED_PATTERN)}).test(t)) ? t : '';
      })()`, 300)
      await waitFor(main, '按钮变禁用', 10000, `(() => {
        const start = document.querySelector(${JSON.stringify(SELECTORS.browserStart)});
        return Boolean(start) && start.hasAttribute('disabled');
      })()`, 300)
      await shoot(main, options.evidenceDir, 'browser-login-init-disabled', shots)
      return { ok: true, scenario, alertText: text, screenshots: shots }
    } catch {
      await shoot(main, options.evidenceDir, 'browser-login-init-disabled-missing', shots)
      return { ok: false, scenario, code: 'DISABLED_COPY_MISSING', message: `init 被拒后没有出现不可用文案或按钮未禁用（锚：${DISABLED_PATTERN}）`, alertText: await alertText(main), screenshots: shots, stderrTail: stderrTailNow() }
    }
  }

  // approve/deny/cancel/lang：等待块出现（copy-link 与 cancel 一起在）。
  try {
    await waitFor(main, '浏览器等待块', 20000, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.browserWaiting)}) && document.querySelector(${JSON.stringify(SELECTORS.browserCopyLink)}) && document.querySelector(${JSON.stringify(SELECTORS.browserCancel)}))`, 300)
  } catch {
    const text = await alertText(main)
    await shoot(main, options.evidenceDir, 'browser-login-waiting-missing', shots)
    return { ok: false, scenario, code: 'WAITING_BLOCK_MISSING', message: '点开始后等待块没有出现', alertText: text, screenshots: shots, stderrTail: stderrTailNow() }
  }
  await shoot(main, options.evidenceDir, `browser-login-${scenario}-waiting`, shots)

  if (scenario === 'cancel') {
    // 取消：等待块消失、开始按钮回来、复制链接消失（授权链接已清，POO-401）。
    try {
      await clickSelector(main, SELECTORS.browserCancel, 10000)
      await waitFor(main, '回到开始态', 15000, `(() => {
        const start = document.querySelector(${JSON.stringify(SELECTORS.browserStart)});
        return Boolean(start)
          && !document.querySelector(${JSON.stringify(SELECTORS.browserWaiting)})
          && !document.querySelector(${JSON.stringify(SELECTORS.browserCopyLink)});
      })()`, 300)
    } catch {
      await shoot(main, options.evidenceDir, 'browser-login-cancel-broken', shots)
      return { ok: false, scenario, code: 'CANCEL_DID_NOT_RESET', message: '点取消后没有回到开始态，或复制链接没有消失', screenshots: shots, stderrTail: stderrTailNow() }
    }
    await shoot(main, options.evidenceDir, 'browser-login-cancelled', shots)
    return { ok: true, scenario, screenshots: shots }
  }

  if (scenario === 'lang') {
    // 语言跟随（POO-401 规则 04）：flow 的 lang 与页面语言映射一致，链接含 lang。
    // 页面语言用开始按钮文案判别：渲染层语言未显式钉死时简体含「浏览器」。
    let flow: PendingFlow
    try {
      flow = await waitForPendingFlow(origin, { exclude: baselineFlowIds })
    } catch (error) {
      await shoot(main, options.evidenceDir, 'browser-login-lang-flow-missing', shots)
      return { ok: false, scenario, code: 'FLOW_NOT_MINTED', message: String(error instanceof Error ? error.message : error), screenshots: shots, stderrTail: stderrTailNow() }
    }
    const expectedLang = startButtonText.includes(ZH_START_TEXT) ? 'zh' : 'en'
    if (flow.lang !== expectedLang) {
      await shoot(main, options.evidenceDir, 'browser-login-lang-mismatch', shots)
      return { ok: false, scenario, code: 'LANG_MISMATCH', message: `flow.lang=${flow.lang} 与页面语言（按钮「${startButtonText}」→ ${expectedLang}）不一致`, screenshots: shots, stderrTail: stderrTailNow() }
    }
    if (!flow.authorizeUrl || !flow.authorizeUrl.includes(`lang=${expectedLang}`)) {
      await shoot(main, options.evidenceDir, 'browser-login-lang-url-missing', shots)
      return { ok: false, scenario, code: 'LANG_MISSING_IN_URL', message: `授权链接没有带 lang=${expectedLang}：${flow.authorizeUrl ?? '(无)'}`, screenshots: shots, stderrTail: stderrTailNow() }
    }
    // 核对完把 flow 批准掉，不留悬挂等待。
    await decide(origin, flow.flowId, 'approve')
    await shoot(main, options.evidenceDir, 'browser-login-lang-checked', shots)
    return { ok: true, scenario, screenshots: shots }
  }

  const flow = await waitForPendingFlow(origin, { exclude: baselineFlowIds })
  await decide(origin, flow.flowId, scenario === 'approve' ? 'approve' : 'deny')

  if (scenario === 'approve') {
    const outcomeExpression = `(async () => {
      const card = document.querySelector(${JSON.stringify(SELECTORS.loginStep)});
      const alert = card ? card.querySelector('[role="alert"]') : null;
      const alertText = alert ? (alert.textContent ?? '').trim() : '';
      if (alertText) return { state: 'error', text: alertText.slice(0, 200) };
      const status = await window.electronAPI.adminGetStatus();
      if (!card && status && status.loggedIn === true) return { state: 'success' };
      return { state: 'pending' };
    })()`
    const deadline = Date.now() + 60000
    let state = 'pending'
    let text = ''
    while (Date.now() < deadline) {
      const outcome = await evaluate<{ state: string; text?: string }>(main, outcomeExpression).catch((): { state: string; text?: string } => ({ state: 'pending' }))
      state = outcome.state
      text = outcome.text ?? ''
      if (state !== 'pending') break
      await sleep(500)
    }
    if (state !== 'success') {
      await shoot(main, options.evidenceDir, 'browser-login-approve-failed', shots)
      return {
        ok: false, scenario,
        code: text ? 'LOGIN_REJECTED' : 'LOGIN_TIMEOUT',
        message: text ? `approve 后登录被拒：${redactSecrets(text)}` : 'approve 后 60 秒内登录没有完成',
        alertText: text, screenshots: shots, stderrTail: stderrTailNow(),
      }
    }
    // 落点：home / space-select / other（30 秒内）。
    let screen: 'home' | 'space-select' | 'other' = 'other'
    const settleDeadline = Date.now() + 30000
    while (Date.now() < settleDeadline) {
      screen = await evaluate<'home' | 'space-select' | 'other'>(main, `(() => {
        if (document.querySelector(${JSON.stringify(SELECTORS.homeHub)})) return 'home';
        if (document.querySelector(${JSON.stringify(SELECTORS.spaceSelectScreen)})) return 'space-select';
        return 'other';
      })()`).catch(() => 'other')
      if (screen !== 'other') break
      await sleep(500)
    }
    await shoot(main, options.evidenceDir, 'browser-login-success', shots)
    return { ok: true, scenario, screen, loggedIn: true, screenshots: shots }
  }

  // deny：alert 拒绝文案出现，等待块消失、开始按钮回来。
  try {
    const text = await waitFor<string>(main, '拒绝文案 alert', 20000, `(() => {
      const el = document.querySelector(${JSON.stringify(SELECTORS.errorAlert)});
      const t = el ? (el.textContent ?? '').trim() : '';
      return (t && new RegExp(${JSON.stringify(DENIED_PATTERN)}).test(t)) ? t : '';
    })()`, 300)
    await shoot(main, options.evidenceDir, 'browser-login-denied', shots)
    const backToStart = await waitFor(main, '开始按钮回到登录卡', 10000, `Boolean(document.querySelector(${JSON.stringify(SELECTORS.browserStart)}) && !document.querySelector(${JSON.stringify(SELECTORS.browserWaiting)}))`, 300)
    void backToStart
    return { ok: true, scenario, alertText: text, screenshots: shots }
  } catch {
    await shoot(main, options.evidenceDir, 'browser-login-denied-missing', shots)
    return { ok: false, scenario, code: 'DENIED_COPY_MISSING', message: `deny 后没有出现拒绝文案（锚：${DENIED_PATTERN}）`, alertText: await alertText(main), screenshots: shots, stderrTail: stderrTailNow() }
  }
}

// ------------------------------------------------------------------ CLI 入口

async function main(): Promise<void> {
  let clientStderrPath: string | null = null
  try {
    const argv = process.argv.slice(2)
    const getArg = (name: string): string | undefined => {
      const index = argv.indexOf(name)
      return index >= 0 ? argv[index + 1] : undefined
    }
    const scenarioArg = getArg('--scenario') ?? 'approve'
    if (scenarioArg !== 'approve' && scenarioArg !== 'deny' && scenarioArg !== 'cancel' && scenarioArg !== 'init-disabled' && scenarioArg !== 'flag-off' && scenarioArg !== 'lang') {
      throw new LiveAdminError('USAGE_ERROR', `--scenario 只收 approve/deny/cancel/init-disabled/flag-off/lang，收到：${scenarioArg}`, 2)
    }
    const scenario = scenarioArg as BrowserLoginScenario
    const evidenceDir = getArg('--evidence-dir') ?? process.env.POLO_ACCEPTANCE_EVIDENCE_DIR
    if (!evidenceDir) {
      throw new LiveAdminError('USAGE_ERROR', 'browser-login.ts 需要 --evidence-dir（或环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR）', 2)
    }
    const dir = resolve(evidenceDir)
    const repoRoot = resolve(getArg('--repo-root') ?? resolve(import.meta.dir, '..', '..', '..', '..'))
    assertOutsideRepo(dir, repoRoot, '证据目录')
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    const instance = Number.parseInt(getArg('--instance') ?? process.env.POLO_LIVE_ADMIN_INSTANCE ?? '907', 10)
    const instanceRoot = getArg('--instance-root')

    const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
    const sessionFile = join(instanceDir, 'session.json')
    clientStderrPath = join(instanceDir, 'run', 'client-stderr.log')
    if (!existsSync(sessionFile)) {
      throw new LiveAdminError('SESSION_NOT_RUNNING', `没有会话文件：${sessionFile}`, 1, '先跑 launch.ts。')
    }
    const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
    if (!session.marker || session.marker !== join(instanceDir, 'run', 'launch-wrapper.cjs')) {
      throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
    }
    const pidAlive = (() => { try { process.kill(session.pid, 0); return true } catch { return false } })()
    if (!pidAlive) throw new LiveAdminError('SESSION_NOT_RUNNING', `客户端进程不在了（pid ${session.pid}）`, 1)
    if (!commandLineOf(session.pid).includes(session.marker)) {
      throw new LiveAdminError('SESSION_NOT_RUNNING', `进程 ${session.pid} 的命令行不带本实例标记（${session.marker}）`, 1)
    }
    const wsProbe = await fetchBrowserWsUrl(session.debug_port, 3000).catch(() => null)
    if (!wsProbe) throw new LiveAdminError('SESSION_NOT_RUNNING', `调试端口 ${session.debug_port} 连不上`, 1)

    const cdp = await CdpClient.connect(session.cdp_ws_url)
    try {
      const mainSession = await attachMainWindow(cdp)
      const origin = fakeAdminOrigin(instanceDir, session.fake_admin_pid)
      const result = await runBrowserLogin(mainSession, scenario, { evidenceDir: dir, fakeAdminOrigin: origin, clientStderrPath })
      writeFileSync(join(dir, `browser-login-${scenario}-result.json`), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = result.ok ? 0 : 1
    } finally {
      cdp.close()
    }
  } catch (error) {
    const tail = error instanceof LiveAdminError && error.stderrTail !== undefined
      ? error.stderrTail
      : clientStderrPath
        ? stderrTail(clientStderrPath) ?? ''
        : ''
    if (error instanceof LiveAdminError) {
      const failure = { ok: false, code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}), stderrTail: tail }
      console.log(JSON.stringify(failure, null, 2))
      process.exitCode = error.exitCode
      return
    }
    const failure = { ok: false, code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error), stderrTail: tail }
    console.log(JSON.stringify(failure, null, 2))
    process.exitCode = 1
  }
}

if (import.meta.main) await main()
