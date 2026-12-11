// 密码登录：把已启动的隔离客户端从登录页推进到主页（Plan「各文件的接口」一节）。
// 收编自（只读参考）：client-rehearsal.mjs 第 498-527（前置页）与 1127-1180 行（登录流程）。
// 选择器集中在顶部常量；错误信息与截图文字一律先过 redactSecrets。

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
  typeInto,
  waitFor,
  type CdpSession,
} from './cdp.ts'
import { assertOutsideRepo, commandLineOf, loadAccountProfile, resolveInstanceDir, LiveAdminError, stderrTail, type AccountProfile, type SessionInfo } from './launch.ts'

export const LOGIN_SELECTORS = {
  loginStep: '[data-testid="admin-login-step"]',
  passwordForm: '[data-testid="admin-password-login-form"]',
  identifier: '#admin-identifier',
  password: '#admin-password',
  methodPassword: '[data-testid="admin-login-method-password"]',
  consent: '[data-testid="login-trust-consent"]',
  submit: '[data-testid="admin-password-login-form"] button[type="submit"]',
  homeAppsTitle: '[data-testid="home-apps-title"]',
  spaceSelectScreen: '[data-testid="product-space-select-screen"]',
  errorAlert: '[data-testid="admin-login-step"] [role="alert"]',
} as const

export interface LoginAccount {
  identifier: string
  password: string
}

export interface LoginOptions {
  timeoutMs?: number
  evidenceDir?: string
  /** 账号档案名：结果 JSON 的 account_profile 写它，不写账号标识（标识不进证据目录与标准输出）。 */
  accountProfile?: string
  /** 实例的客户端标准错误路径：失败输出带它的脱敏末尾（读不到置空串）。 */
  clientStderrPath?: string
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
      `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeAppsTitle)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)}))`,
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
async function waitLoginOutcome(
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
async function whichScreen(session: CdpSession): Promise<'home' | 'space-select' | 'other'> {
  const screen = await evaluate<string>(
    session,
    `(() => {
      if (document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeAppsTitle)})) return 'home';
      if (document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)})) return 'space-select';
      return 'other';
    })()`,
  ).catch(() => 'other')
  return screen === 'home' ? 'home' : screen === 'space-select' ? 'space-select' : 'other'
}

export async function loginWithPassword(
  session: CdpSession,
  account: LoginAccount,
  options: LoginOptions = {},
): Promise<LoginResult> {
  const timeoutMs = options.timeoutMs ?? 120000
  const shots: string[] = []
  registerSecret(account.password)
  // 失败输出统一带客户端标准错误末尾（读不到置空串）；login-result.json 与标准输出同形。
  const stderrTailNow = (): string => (options.clientStderrPath ? stderrTail(options.clientStderrPath) ?? '' : '')

  // 已在主页就直接成功。
  const already = await evaluate<boolean>(
    session,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeAppsTitle)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)}))`,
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

  // 服务端开了验证码登录时默认显示手机表单，先点「密码登录」切换。
  const needSwitch = await evaluate<boolean>(
    session,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.methodPassword)}))`,
  ).catch(() => false)
  if (needSwitch) {
    await clickSelector(session, LOGIN_SELECTORS.methodPassword, 10000)
  }
  try {
    await waitFor(session, '密码表单 admin-password-login-form', 30000, `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.passwordForm)}))`, 300)
  } catch {
    await shoot(session, options.evidenceDir, 'login-password-form-missing', shots)
    return { ok: false, code: 'LOGIN_CARD_NOT_REACHED', message: '密码登录表单没有出现', screenshots: shots, stderrTail: stderrTailNow() }
  }

  // 输入账号与密码（真实输入）。
  await typeInto(session, LOGIN_SELECTORS.identifier, account.identifier, 15000)
  await typeInto(session, LOGIN_SELECTORS.password, account.password, 15000)
  await shoot(session, options.evidenceDir, 'login-page-filled', shots)

  // 同意框没勾就真实点击，等它变成已勾选。
  const consentChecked = `document.querySelector(${JSON.stringify(LOGIN_SELECTORS.consent)})?.checked === true`
  if (!(await evaluate<boolean>(session, consentChecked).catch(() => false))) {
    await clickSelector(session, LOGIN_SELECTORS.consent, 10000)
    await waitFor(session, '同意框勾选', 5000, consentChecked, 200)
  }

  // 真实点击提交。
  await clickSelector(session, LOGIN_SELECTORS.submit, 10000)

  // 等结果。
  const outcome = await waitLoginOutcome(session, timeoutMs)
  if (outcome.state !== 'success') {
    await shoot(session, options.evidenceDir, 'login-failed', shots)
    if (outcome.text === '__timeout__') {
      return { ok: false, code: 'LOGIN_TIMEOUT', message: `${timeoutMs}ms 内登录没有完成`, screenshots: shots, stderrTail: stderrTailNow() }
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
    // 输密码之前核对：这个 pid 的命令行确实带着本实例的标记路径（不只看进程号和端口）。
    if (!commandLineOf(session.pid).includes(session.marker)) {
      throw new LiveAdminError('SESSION_NOT_RUNNING', `进程 ${session.pid} 的命令行不带本实例标记（${session.marker}），不是本实例的客户端`, 1)
    }
    const wsProbe = await fetchBrowserWsUrl(session.debug_port, 3000).catch(() => null)
    if (!wsProbe) throw new LiveAdminError('SESSION_NOT_RUNNING', `调试端口 ${session.debug_port} 连不上`, 1)

    // 2) 账号：--account 优先，其次会话里记的；都没有时只有假服务模式缺省 fake。
    const profile = resolveLoginProfile(profileName, session)
    const account: AccountProfile = await loadAccountProfile(profile)

    // 3) 连上，附着主窗口。
    const cdp = await CdpClient.connect(session.cdp_ws_url)
    try {
      const main = await attachMainWindow(cdp)
      const result = await loginWithPassword(main, account, { evidenceDir: dir, accountProfile: profile, clientStderrPath })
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
