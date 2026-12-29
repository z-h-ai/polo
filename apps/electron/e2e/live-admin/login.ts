// 浏览器授权登录：把已启动的隔离客户端从登录卡推进到主页（POO-401）。
// 命令行参数与结果 JSON 形状不变。登录走哪条路由 resolveLoginMode 定：
// - 假服务实例（launch --fake-admin）：browser-login-driver 调决策端点批准；
// - 真实地址实例（launch --admin-url，如 staging）：缺省全自动——复用
//   browser-login-real.ts 的 journey（密码预登录 + consent 批准），不需要人在浏览器里确认；
// - 真实地址实例 + --manual：才等真人在浏览器里确认（缺省超时 5 分钟）。
// 真实地址「全自动」是缺省值：验收账号登录属绿单（Agent 自主执行），等人确认会让
// 验收停在登录这一步；journey 的重登（apps-refactor）也靠这个缺省值免人工。
// 选择器集中在顶部常量；错误信息与截图文字先过 redactSecrets。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CdpClient,
  attachMainWindow,
  clickAt,
  clickSelector,
  evaluate,
  fetchBrowserWsUrl,
  redactSecrets,
  registerSecret,
  screenshot,
  sleep,
  waitFor,
  type CdpSession,
} from './cdp.ts'
import {
  assertOutsideRepo,
  commandLineOf,
  loadAccountProfile,
  resolveInstanceDir,
  LiveAdminError,
  stderrTail,
  validateAdminUrl,
  type SessionInfo,
} from './launch.ts'
import { decide, fakeAdminOrigin, pendingFlowIds, waitForPendingFlow } from './browser-login-driver.ts'

export const LOGIN_SELECTORS = {
  loginStep: '[data-testid="admin-login-step"]',
  browserStart: '[data-testid="admin-browser-login-start"]',
  browserWaiting: '[data-testid="admin-browser-login-waiting"]',
  // POO-430 Fix-B：home-apps-title 在 loading/失败相位被相位面抑制（U5），
  // 「已登录落点」判定改用始终渲染的首页根节点 home-app-hub（相位无关）。
  homeHub: '[data-testid="home-app-hub"]',
  spaceSelectScreen: '[data-testid="product-space-select-screen"]',
  errorAlert: '[data-testid="admin-login-step"] [role="alert"]',
} as const

/** 登录走的路：假服务自动批准 / 真实地址全自动 / 等真人确认。 */
export type LoginMode = 'fake-auto' | 'real-auto' | 'manual'

/**
 * 登录走哪条路（纯函数，单测钉形状）：
 * - 假服务实例一律由决策端点批准（--manual 对它没有意义，假服务里没有真人可等）；
 * - 真实地址实例缺省全自动（密码预登录 + consent 批准）；
 * - 真实地址实例显式 --manual 才等真人在浏览器里确认。
 */
export function resolveLoginMode(fakeAdmin: boolean, manual: boolean): LoginMode {
  if (fakeAdmin) return 'fake-auto'
  return manual ? 'manual' : 'real-auto'
}

export interface LoginOptions {
  /** 登录等待预算；缺省 5 分钟（--manual 的真实地址实例等真人在浏览器确认）。 */
  timeoutMs?: number
  evidenceDir?: string
  /** 账号档案名：结果 JSON 的 account_profile 写它，不写账号标识（标识不进证据目录与标准输出）。 */
  accountProfile?: string
  /** 实例的客户端标准错误路径：失败输出带它的脱敏末尾（读不到置空串）。 */
  clientStderrPath?: string
  /** 假服务实例的 origin：给了就由决策端点自动批准；不给即等真人（只有 --manual 路径会这样）。 */
  fakeAdminOrigin?: string
}

export type LoginResult =
  | { ok: true; screen: 'home' | 'space-select' | 'other'; screenshots: string[]; account_profile: string }
  | { ok: false; code: string; message: string; screenshots: string[]; hint?: string; stderrTail: string }

// 前置页按钮文字：继续/开始/下一步/跳过……
const CONTINUE_PATTERN = '继续|开始|下一步|跳过|知道了|完成|进入|确认|Continue|Start|Skip|Get started|Done|Next|Enter|Confirm'
const LANGUAGE_PATTERN = '中文|English|日本語|한국어|Français|Deutsch|Español|Português|Русский|繁體中文'

async function shoot(session: CdpSession, evidenceDir: string | undefined, name: string, shots: string[]): Promise<string | null> {
  if (!evidenceDir) return null
  const file = join(evidenceDir, `${name}.png`)
  try {
    await screenshot(session, file)
    shots.push(file)
    return file
  } catch { return null }
}

/**
 * 过前置页：最多 8 轮点击「继续/开始/语言」类按钮，空转 6 轮停。
 * 返回每轮看到的画面文字（已截断）。
 */
export async function passThroughPreScreens(session: CdpSession): Promise<string[]> {
  const seen: string[] = []
  let handled = 0
  let idle = 0
  while (handled < 8 && idle < 6) {
    const done = await evaluate<boolean>(
      session,
      `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeHub)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)}))`,
    ).catch(() => true)
    if (done) break
    const screenText = await evaluate<string>(
      session,
      '(() => { const el = document.body; return el ? (el.innerText ?? "").replace(/\\s+/g, " ").trim().slice(0, 160) : "" })()',
    ).catch(() => '')
    seen.push(screenText)
    const clicked = await evaluate<{ x: number; y: number; label: string } | null>(session, `(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const nodes = [...document.querySelectorAll('button,[role="button"],[role="option"],[role="radio"],[role="menuitem"]')].filter(visible);
      const cont = new RegExp(${JSON.stringify(CONTINUE_PATTERN)}, 'i');
      const lang = new RegExp(${JSON.stringify(LANGUAGE_PATTERN)});
      const label = (el) => (el.textContent ?? '').trim();
      const el = nodes.find((x) => x.getAttribute('data-testid') === 'product-space-select-confirm')
        ?? nodes.find((x) => label(x).length < 16 && cont.test(label(x)))
        ?? nodes.find((x) => label(x).length < 16 && lang.test(label(x)));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: label(el).slice(0, 24) };
    })()`).catch(() => null)
    if (clicked) {
      await clickAt(session, clicked.x, clicked.y)
      idle = 0
      handled += 1
      await sleep(900)
    } else {
      idle += 1
      await sleep(700)
    }
  }
  return seen
}

/** 等 120 秒：登录卡片消失且 adminGetStatus().loggedIn 为 true；错误框文字报 LOGIN_REJECTED。 */
// browser-login-real.ts（POO-430 真链路 journey）复用同一等待。
export async function waitLoginOutcome(
  session: CdpSession,
  timeoutMs: number,
): Promise<{ state: 'success' } | { state: 'error'; text: string }> {
  const outcomeExpression = `(async () => {
    const card = document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)});
    const alert = card ? card.querySelector('[role="alert"]') : null;
    const alertText = alert ? (alert.textContent ?? '').trim() : '';
    if (alertText) return { state: 'error', text: alertText.slice(0, 200) };
    const status = await window.electronAPI.adminGetStatus();
    if (!card && status && status.loggedIn === true) return { state: 'success' };
    return { state: 'pending' };
  })()`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const outcome = await evaluate<{ state: string; text?: string }>(session, outcomeExpression).catch(() => ({ state: 'pending' }) as { state: string; text?: string })
    if (outcome.state === 'success') return { state: 'success' }
    if (outcome.state === 'error') return { state: 'error', text: outcome.text ?? '' }
    await sleep(500)
  }
  return { state: 'error', text: '__timeout__' }
}

/** 判断最终落点：home / space-select / other。 */
// browser-login-real.ts（POO-430 真链路 journey）复用同一判定。
export async function whichScreen(session: CdpSession): Promise<'home' | 'space-select' | 'other'> {
  const screen = await evaluate<string>(
    session,
    `(() => {
      if (document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeHub)})) return 'home';
      if (document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)})) return 'space-select';
      return 'other';
    })()`,
  ).catch(() => 'other')
  return screen === 'home' ? 'home' : screen === 'space-select' ? 'space-select' : 'other'
}

export async function loginWithBrowser(
  session: CdpSession,
  options: LoginOptions = {},
): Promise<LoginResult> {
  const timeoutMs = options.timeoutMs ?? 300_000
  const shots: string[] = []
  // 失败输出统一带客户端标准错误末尾（读不到置空串）；login-result.json 与标准输出同形。
  const stderrTailNow = (): string => (options.clientStderrPath ? stderrTail(options.clientStderrPath) ?? '' : '')

  // 已在主页就直接成功。
  const already = await evaluate<boolean>(
    session,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeHub)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)}))`,
  ).catch(() => false)
  if (already) {
    return { ok: true, screen: await whichScreen(session), screenshots: shots, account_profile: options.accountProfile ?? '' }
  }

  // 过前置页，等登录卡片。
  await passThroughPreScreens(session)
  try {
    await waitFor(session, '登录卡片 admin-login-step', 30000, `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)}))`, 400)
  } catch {
    await shoot(session, options.evidenceDir, 'login-card-not-reached', shots)
    return { ok: false, code: 'LOGIN_CARD_NOT_REACHED', message: '30 秒内登录卡片没有出现', screenshots: shots, stderrTail: stderrTailNow() }
  }

  // 等开始按钮可点：部署开关关（按钮禁用）即返回不可用，不再有表单可退。
  try {
    await waitFor(session, '浏览器开始按钮可点', 30000, `(() => {
      const start = document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserStart)});
      return Boolean(start) && !start.hasAttribute('disabled');
    })()`, 300)
  } catch {
    await shoot(session, options.evidenceDir, 'login-browser-start-unavailable', shots)
    const buttonPresent = await evaluate<boolean>(
      session,
      `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserStart)}))`,
    ).catch(() => false)
    if (!buttonPresent) {
      return { ok: false, code: 'LOGIN_CARD_NOT_REACHED', message: '浏览器开始按钮没有出现（配置读取未完成或卡片异常）', screenshots: shots, stderrTail: stderrTailNow() }
    }
    return {
      ok: false,
      code: 'BROWSER_LOGIN_UNAVAILABLE',
      message: '浏览器登录按钮不可用（部署开关关）：' + redactSecrets((await evaluate<string>(
        session,
        `(() => { const el = document.querySelector(${JSON.stringify(LOGIN_SELECTORS.errorAlert)}); return el ? (el.textContent ?? '').trim() : '' })()`,
      ).catch(() => '')).slice(0, 200)),
      screenshots: shots,
      stderrTail: stderrTailNow(),
    }
  }

  // 真实点击开始：mint flow、打开授权页、进入等待块。
  // 点击前的 flow 基线：等待里只认这次点击新铸造的 flow（POO-401 复查修复）。
  const baselineFlowIds = options.fakeAdminOrigin
    ? await pendingFlowIds(options.fakeAdminOrigin).catch(() => new Set<string>())
    : new Set<string>()
  await clickSelector(session, LOGIN_SELECTORS.browserStart, 10000)
  try {
    await waitFor(session, '浏览器等待块 admin-browser-login-waiting', 30000, `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserWaiting)}))`, 300)
  } catch {
    await shoot(session, options.evidenceDir, 'login-browser-waiting-missing', shots)
    return { ok: false, code: 'LOGIN_CARD_NOT_REACHED', message: '点开始后等待块没有出现', screenshots: shots, stderrTail: stderrTailNow() }
  }
  await shoot(session, options.evidenceDir, 'login-browser-waiting', shots)

  // 批准：假服务实例由决策端点扮演「用户确认」；--manual 的真实地址实例等真人（timeoutMs 兜底）。
  // （真实地址的缺省全自动路径不进本函数：见 main() 的 real-auto 分支。）
  if (options.fakeAdminOrigin) {
    try {
      const flow = await waitForPendingFlow(options.fakeAdminOrigin, { exclude: baselineFlowIds })
      await decide(options.fakeAdminOrigin, flow.flowId, 'approve')
    } catch (error) {
      await shoot(session, options.evidenceDir, 'login-browser-decide-failed', shots)
      return { ok: false, code: 'DECIDE_FAILED', message: `决策端点批准失败：${error instanceof Error ? error.message : String(error)}`, screenshots: shots, stderrTail: stderrTailNow() }
    }
  }

  // 等结果。
  const outcome = await waitLoginOutcome(session, timeoutMs)
  if (outcome.state !== 'success') {
    await shoot(session, options.evidenceDir, 'login-failed', shots)
    if (outcome.text === '__timeout__') {
      return { ok: false, code: 'LOGIN_TIMEOUT', message: `${timeoutMs}ms 内登录没有完成${options.fakeAdminOrigin ? '' : '（--manual：请在打开的浏览器页面里确认登录）'}`, screenshots: shots, stderrTail: stderrTailNow() }
    }
    return { ok: false, code: 'LOGIN_REJECTED', message: `登录被拒绝：${redactSecrets(outcome.text)}`, screenshots: shots, stderrTail: stderrTailNow() }
  }

  // 成功后再等 30 秒看落在哪一页。
  const settleDeadline = Date.now() + 30000
  let screen: 'home' | 'space-select' | 'other' = 'other'
  while (Date.now() < settleDeadline) {
    screen = await whichScreen(session)
    if (screen !== 'other') break
    await sleep(500)
  }
  await shoot(session, options.evidenceDir, 'login-success', shots)
  return { ok: true, screen, screenshots: shots, account_profile: options.accountProfile ?? '' }
}

/**
 * 登录账号档案：--account 优先，其次会话里记的；都没有时只有假服务模式的实例
 * 才允许内置 fake——连真实地址的实例缺档案名是用法错误，不能把假账号提交上去。
 */
export function resolveLoginProfile(
  explicit: string,
  session: { account_profile?: string; admin_url_source?: string },
): string {
  const profile = explicit || session.account_profile || ''
  if (profile) return profile
  if (session.admin_url_source === 'fake-admin') return 'fake'
  throw new LiveAdminError('USAGE_ERROR', '会话里没有记账号档案，该实例也不是假服务模式；请用 --account 指定档案名', 2)
}

// ------------------------------------------------------------------ CLI 入口

async function main(): Promise<void> {
  // 登录面对的是已启动实例，失败输出统一带它的客户端标准错误末尾（catch 里用）；
  // 实例目录还没算出时置 null，catch 里兜底为空串。
  let clientStderrPath: string | null = null
  try {
    const argv = process.argv.slice(2)
    const getArg = (name: string): string | undefined => {
      const index = argv.indexOf(name)
      return index >= 0 ? argv[index + 1] : undefined
    }
    const evidenceDir = getArg('--evidence-dir') ?? process.env.POLO_ACCEPTANCE_EVIDENCE_DIR
    if (!evidenceDir) {
      throw new LiveAdminError('USAGE_ERROR', 'login.ts 需要 --evidence-dir（或环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR）', 2)
    }
    const dir = resolve(evidenceDir)
    const repoRoot = resolve(getArg('--repo-root') ?? resolve(import.meta.dir, '..', '..', '..', '..'))
    // 证据目录与启动命令同一规则：不得落在工作树内，建目录之前先拒绝。
    assertOutsideRepo(dir, repoRoot, '证据目录')
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    const instance = Number.parseInt(getArg('--instance') ?? process.env.POLO_LIVE_ADMIN_INSTANCE ?? '907', 10)
    const profileName = getArg('--account') ?? ''
    // 与 launch/stop 同一个 --instance-root：推回同一实例目录才能找到会话文件。
    const instanceRoot = getArg('--instance-root')
    // 真实地址实例显式 --manual 才等真人；缺省全自动（见文件头）。
    const manual = argv.includes('--manual')

    // 1) 读会话文件；进程还在且调试端口能连。
    const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
    const sessionFile = join(instanceDir, 'session.json')
    clientStderrPath = join(instanceDir, 'run', 'client-stderr.log')
    if (!existsSync(sessionFile)) {
      throw new LiveAdminError('SESSION_NOT_RUNNING', `没有会话文件：${sessionFile}`, 1, '先跑 launch.ts。')
    }
    const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
    // 会话里的 marker 必须严格等于本实例算出的包装入口路径：损坏或被改短的会话文件
    // （以后缀结尾的相对式、上跳路径）不能用来定位实例。
    if (!session.marker || session.marker !== join(instanceDir, 'run', 'launch-wrapper.cjs')) {
      throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
    }
    const pidAlive = (() => { try { process.kill(session.pid, 0); return true } catch { return false } })()
    if (!pidAlive) throw new LiveAdminError('SESSION_NOT_RUNNING', `客户端进程不在了（pid ${session.pid}）`, 1)
    // 动实例之前核对：这个 pid 的命令行确实带着本实例的标记路径（不只看进程号和端口）。
    if (!commandLineOf(session.pid).includes(session.marker)) {
      throw new LiveAdminError('SESSION_NOT_RUNNING', `进程 ${session.pid} 的命令行不带本实例标记（${session.marker}），不是本实例的客户端`, 1)
    }
    const wsProbe = await fetchBrowserWsUrl(session.debug_port, 3000).catch(() => null)
    if (!wsProbe) throw new LiveAdminError('SESSION_NOT_RUNNING', `调试端口 ${session.debug_port} 连不上`, 1)

    // 2) 档案名：--account 优先，其次会话里记的；都没有时只有假服务模式缺省
    //    fake。名字进结果 JSON（account_profile）；密码只在真实地址全自动路径上读
    //    （本进程内使用，不进命令行/日志/证据），假服务与 --manual 都不读账号档案。
    const profile = resolveLoginProfile(profileName, session)
    const mode = resolveLoginMode(session.fake_admin_pid != null, manual)

    // 3a) 真实地址缺省：全自动（密码预登录 + consent 批准），与 browser-login-real.ts
    //     approve 同一条链——动态导入：它静态依赖本文件的选择器与等待函数，本文件只在
    //     走到这里时才需要它。admin_url 再过一次生产检查（launch 已查过，这里不凭会话文件放行）。
    if (mode === 'real-auto') {
      const account = await loadAccountProfile(profile, getArg('--accounts-file'))
      registerSecret(account.password)
      registerSecret(account.identifier)
      const { runBrowserLoginRealJourney } = await import('./browser-login-real.ts')
      const result = await runBrowserLoginRealJourney(session, {
        instanceDir,
        scenario: 'approve',
        adminOrigin: validateAdminUrl(session.admin_url, repoRoot).origin,
        evidenceDir: dir,
        accountProfile: profile,
        identifier: account.identifier,
        password: account.password,
        clientStderrPath: clientStderrPath ?? undefined,
      })
      writeFileSync(join(dir, 'login-result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = result.ok ? 0 : 1
      return
    }

    // 3b) 假服务实例由决策端点自动批准；--manual 的真实地址实例等真人。
    const fakeOrigin = mode === 'fake-auto' && session.fake_admin_pid != null
      ? fakeAdminOrigin(instanceDir, session.fake_admin_pid)
      : undefined
    const cdp = await CdpClient.connect(session.cdp_ws_url)
    try {
      const main = await attachMainWindow(cdp)
      const result = await loginWithBrowser(main, { evidenceDir: dir, accountProfile: profile, clientStderrPath, fakeAdminOrigin: fakeOrigin })
      writeFileSync(join(dir, 'login-result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = result.ok ? 0 : 1
    } finally {
      cdp.close()
    }
  } catch (error) {
    // 失败输出统一带 stderrTail（客户端标准错误末 20 行，已脱敏）；错误自带、或实例目录
    // 还没算出、或日志读不到时兜底为空串——字段形状一致，排障入口始终是 run/client-stderr.log。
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
