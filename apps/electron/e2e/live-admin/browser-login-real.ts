// POO-430 真链路浏览器登录 journey：对连真实地址（launch.ts --admin-url，如 staging）
// 的隔离客户端，用「密码预登录 + 真实 consent 页」走完浏览器登录。
//
// 与 browser-login.ts（fake-admin 决策端点扮演确认）不同，这里没有人肉或假端点：
// headless Chrome 打开 authorizeUrl（与 admin 同源）→ 在同一页面上下文里 fetch
// POST /api/auth/login（头 x-client: organization-console，body {identifier, password}，
// business 账号只发 organization_session HttpOnly cookie）→ cookie 落进这个 Chrome
// 的 cookie jar → 重新 goto authorizeUrl → 确认页直接出 consent 卡 → 点击批准/拒绝
// → 客户端侧轮询登录结果。密码预登录是 staging 验收唯一不需要短信的可行路径。
//
// authorizeUrl 来源：客户端登录卡的「复制登录链接」按钮（Electron clipboard 写的是
// 系统剪贴板），本进程 pbpaste 轮询读取。客户端点开始触发的 shell.openExternal 由
// launch wrapper 拦成「录制不真开」（POO-544，记录在实例 run/open-external.jsonl），
// 用户日常浏览器零新页；本 journey 断言录制记录与剪贴板 authorizeUrl 一致。
//
// 用法（先 launch.ts 起实例，--admin-url 与本 journey 的 --admin-origin 必须同源）：
//   bun apps/electron/e2e/live-admin/launch.ts --admin-url https://staging.admin.z-h-ai.com/ --account enterprise
//   bun apps/electron/e2e/live-admin/browser-login-real.ts --instance 931 --evidence-dir <目录> \
//     --admin-origin https://staging.admin.z-h-ai.com --scenario approve --account-role enterprise
//
// consent 卡账号标签默认「非空即放行」：displayName 与档案 identifier 末四位不一致
// 不再误报 ACCOUNT_LABEL_MISMATCH（结果 JSON 记 account_label_check=accepted-non-matching
// 与 account_label，stderr 有提示）；--strict-account-label 恢复末四位严格断言。
//
// 短信验证码模式（--sms-bearer，polo-admin 仓 scripts/run-phone-auth-e2e.ts 起的
// provider）只在参数层预留，尚未实现：给了参数直接报用法错误。

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  attachMainWindow,
  attachTarget,
  CdpClient,
  clickSelector,
  evaluate,
  fetchBrowserWsUrl,
  listTargets,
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
  LiveAdminError,
  resolveInstanceDir,
  stderrTail,
  validateAdminUrl,
  type SessionInfo,
} from './launch.ts'
import { LOGIN_SELECTORS, passThroughPreScreens, waitLoginOutcome, whichScreen } from './login.ts'

// ------------------------------------------------------------------ 常量与选择器

/** 系统客户端（login 卡）选择器集中在 login.ts；consent 页选择器出自 polo-admin
 *  仓 /desktop-login 确认页组件（src/app/desktop-login/desktop-login-views.tsx，
 *  按钮见 185/186 行，账号标签见 176 行）。 */
export const CONSENT_SELECTORS = {
  consentCard: '[data-testid="desktop-login-consent"]',
  consentForm: '[data-testid="desktop-login-consent-form"]',
  approveButton: '[data-testid="desktop-login-approve"]',
  denyButton: '[data-testid="desktop-login-cancel"]',
  accountLabel: '[data-testid="desktop-login-consent-account"]',
  noticeCode: '[data-testid="desktop-login-notice-code"]',
} as const

/** authorizeUrl 的路径与 flow 参数名（polo-admin 仓 src/lib/desktop-login-http.ts 13/29 行）。 */
const AUTHORIZE_PATH_PREFIX = '/desktop-login'
const FLOW_QUERY_PARAM = 'flow'
/** 密码预登录的客户端头（x-client）；organization-console 才发 organization_session cookie。 */
const LOGIN_X_CLIENT = 'organization-console'

/** deny 后客户端登录卡的拒绝文案锚（与 browser-login.ts 的 DENIED_PATTERN 同一 locale 键）。 */
const DENIED_PATTERN = 'declined in the browser|拒绝了本次登录'

const CHROME_DEFAULT_BINARY = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const CHROME_START_TIMEOUT_MS = 20000
const PAGE_LOAD_TIMEOUT_MS = 20000
const CONSENT_WAIT_TIMEOUT_MS = 20000
const CLIPBOARD_TIMEOUT_MS = 20000
const CLIPBOARD_POLL_INTERVAL_MS = 400
const CLIPBOARD_RECLICK_INTERVAL_MS = 4000
/** deny 文案的等待：客户端轮询周期是秒级，60 秒足够覆盖网络抖动。 */
const DENIED_WAIT_TIMEOUT_MS = 60000
/** open-external 录制的等待：wrapper 在点开始时就同步写文件，5 秒足够覆盖调度抖动。 */
const OPEN_EXTERNAL_RECORD_TIMEOUT_MS = 5000
const OPEN_EXTERNAL_RECORD_POLL_INTERVAL_MS = 300
/** 录制文件名（wrapper config 的 open_external_log，落在实例 run 目录）。 */
const OPEN_EXTERNAL_LOG_BASENAME = 'open-external.jsonl'

export type BrowserLoginRealScenario = 'approve' | 'deny'

export type BrowserLoginRealResult =
  | {
      ok: true
      scenario: BrowserLoginRealScenario
      screen: 'home' | 'space-select' | 'other' | 'login-card'
      screenshots: string[]
      account_profile: string
      alertText?: string
      /** consent 卡账号标签非空但末四位与 identifier 不一致、默认放行时记录（标签是 displayName，非机密）。 */
      account_label?: string
      account_label_check?: 'accepted-non-matching'
      /** open-external.jsonl 里的记录数（POO-544；未接录制文件时为 0）。 */
      open_external_recorded: number
    }
  | {
      ok: false
      scenario: BrowserLoginRealScenario
      code: string
      message: string
      screenshots: string[]
      hint?: string
      stderrTail: string
      /** open-external.jsonl 里的记录数（POO-544；失败时刻读取，未接录制文件时为 0）。 */
      open_external_recorded: number
    }

// ------------------------------------------------------------------ 纯函数（单测钉形状）

/**
 * 剪贴板文本是否是本部署的 authorizeUrl：http(s)、与 --admin-origin 同源、
 * 路径 /desktop-login、带非空 flow 参数。合法返回原文，否则 null。
 */
export function clipboardAuthorizeUrl(text: string, expectedOrigin: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { return null }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.origin !== expectedOrigin) return null
  if (!parsed.pathname.startsWith(AUTHORIZE_PATH_PREFIX)) return null
  if (!parsed.searchParams.get(FLOW_QUERY_PARAM)) return null
  return trimmed
}

/**
 * consent 页的账号标签（displayName ?? 打码手机号 +86****5678 ?? username，
 * polo-admin page.tsx readBrowserIdentity）是否与档案 identifier 对得上：
 * 打码形保留末四位，断言「标签以 identifier 末四位结尾」。
 */
export function accountLabelMatchesIdentifier(label: string, identifier: string): boolean {
  if (!label || !identifier) return false
  const suffix = identifier.slice(-4)
  return suffix.length > 0 && label.endsWith(suffix)
}

/** consent 卡账号标签的处置决定：pass 原样通过；accept 放行并记录标签；fail 终止 journey。 */
export type AccountLabelDecision =
  | { action: 'pass' }
  | { action: 'accept'; accountLabel: string }
  | { action: 'fail'; reason: 'empty-label' | 'strict-mismatch' }

/**
 * 账号标签的处置策略：
 * - 标签与档案 identifier 末四位一致（accountLabelMatchesIdentifier）→ pass。
 * - 标签非空但不一致 → 默认 accept（标签优先显示 displayName，真实验收账号设了
 *   displayName 是常态；截图人工核验兜底，结果 JSON 记 accepted-non-matching）；
 *   strictAccountLabel（--strict-account-label）时恢复旧断言，fail('strict-mismatch')。
 * - 标签为空 → 两种模式都 fail('empty-label')，无法核对账号。
 */
export function decideAccountLabel(label: string, identifier: string, strictAccountLabel: boolean): AccountLabelDecision {
  if (accountLabelMatchesIdentifier(label, identifier)) return { action: 'pass' }
  if (!strictAccountLabel && label) return { action: 'accept', accountLabel: label }
  return { action: 'fail', reason: strictAccountLabel && label ? 'strict-mismatch' : 'empty-label' }
}

// ------------------------------------------------------------------ openExternal 录制（POO-544）

/** open-external.jsonl 的一行（wrapper 把 shell.openExternal 拦成录制不真开时写入）。 */
export interface OpenExternalRecord { ts: string; url: string }

/**
 * 解析 open-external.jsonl：一行一条 {ts,url} 的 JSONL。缺文件返回空数组；
 * 空行、坏行、缺字段的行跳过（录制的容错口径与 readOpenExternalCount 一致）。
 */
export function readOpenExternalRecords(path: string): OpenExternalRecord[] {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const records: OpenExternalRecord[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as { ts?: unknown; url?: unknown }
      if (typeof parsed?.ts === 'string' && typeof parsed?.url === 'string') {
        records.push({ ts: parsed.ts, url: parsed.url })
      }
    } catch { /* 坏行跳过 */ }
  }
  return records
}

/** 录制记录里是否已有与本次 authorizeUrl 完全一致的记录（同源同 flow，字符串相等）。 */
export function openExternalRecorded(records: OpenExternalRecord[], authorizeUrl: string): boolean {
  return records.some((record) => record.url === authorizeUrl)
}

/** deny 收尾断言的结论：ok，或带一句可回显的原因。 */
export type DenyOpenExternalCheck = { ok: true } | { ok: false; reason: string }

/**
 * deny 场景的 open-external 录制断言（journey 成功收尾时调用）：录制文件必须
 * 恰有 1 条记录，且 url 与本次 authorizeUrl 一致——多了说明 wrapper 只放行了
 * 别的调用，对不上说明录的是别的 flow；都不允许。
 */
export function checkDenyOpenExternalRecord(records: OpenExternalRecord[], authorizeUrl: string): DenyOpenExternalCheck {
  const matching = records.filter((record) => record.url === authorizeUrl).length
  if (records.length === 1 && matching === 1) return { ok: true }
  return {
    ok: false,
    reason: `deny 收尾断言失败：open-external.jsonl 应恰有 1 条与本次 authorizeUrl 一致的记录，实际 ${records.length} 条（URL 一致 ${matching} 条）`,
  }
}

// ------------------------------------------------------------------ headless Chrome

interface HeadlessChromeHandle {
  child: ChildProcess
  wsUrl: string
  userDataDir: string
}

/**
 * 起独立 headless Chrome（每次新建 user-data-dir，cookie jar 只属于本次）。
 * --remote-debugging-port=0 时从 stderr 解析「DevTools listening on ws://…」；
 * 固定端口（--chrome-debug-port）改轮询 /json/version（fetchBrowserWsUrl）。
 */
async function launchHeadlessChrome(options: { binary: string; debugPort: number }): Promise<HeadlessChromeHandle> {
  const userDataDir = mkdtempSync(join(tmpdir(), 'browser-login-real-chrome-'))
  const child = spawn(options.binary, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${options.debugPort}`,
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })

  let stderrText = ''
  const wsFromStderr = new Promise<string>((resolveWs, rejectWs) => {
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString()
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrText)
      if (match) resolveWs(match[1])
    })
    child.once('exit', () => rejectWs(new LiveAdminError('CHROME_LAUNCH_FAILED', 'headless Chrome 提前退出（没等到 DevTools 监听行）', 1)))
  })
  // 超时/失败路径上的悬挂 rejection 不炸进程。
  wsFromStderr.catch(() => {})

  const deadline = Date.now() + CHROME_START_TIMEOUT_MS
  let wsUrl: string | null = null
  if (options.debugPort > 0) {
    while (Date.now() < deadline && !wsUrl) {
      if (child.exitCode !== null || child.signalCode !== null) break
      wsUrl = await fetchBrowserWsUrl(options.debugPort, 2000).catch(() => null)
      if (!wsUrl) await sleep(300)
    }
  } else {
    // 计时器在 race 出结果后清掉，不挂事件循环（否则进程收尾要多等满 20 秒）。
    let startTimer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<null>((resolveTimer) => {
      startTimer = setTimeout(() => resolveTimer(null), CHROME_START_TIMEOUT_MS)
    })
    wsUrl = await Promise.race([wsFromStderr.catch(() => null), timeout])
    if (startTimer) clearTimeout(startTimer)
  }
  if (!wsUrl) {
    await killChrome(child)
    rmSync(userDataDir, { recursive: true, force: true })
    throw new LiveAdminError(
      'CHROME_LAUNCH_FAILED',
      `${CHROME_START_TIMEOUT_MS}ms 内没拿到 headless Chrome 的调试 WebSocket${options.debugPort > 0 ? '（/json/version 轮询超时）' : '（stderr 未出现 DevTools listening 行）'}`,
      1,
      '核对 --chrome-binary 指向的 Chrome 可执行文件存在；或用 --chrome-debug-port 指定固定端口。',
    )
  }
  return { child, wsUrl, userDataDir }
}

/** 关 Chrome：先 SIGTERM 给 3 秒善后，不退再 SIGKILL。 */
async function killChrome(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>((resolveKill) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      resolveKill()
    }, 3000)
    child.once('exit', () => { clearTimeout(timer); resolveKill() })
  })
}

/** 附着 headless Chrome 的首个 page 目标（--headless=new 自带 about:blank）。 */
async function attachChromePage(cdp: CdpClient, timeoutMs = CHROME_START_TIMEOUT_MS): Promise<CdpSession> {
  const deadline = Date.now() + timeoutMs
  let lastSeen = ''
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(cdp)
      lastSeen = targets.map((t) => `${t.type}:${t.url}`).join('\n')
      const page = targets.find((t) => t.type === 'page')
      if (page) return await attachTarget(cdp, page)
    } catch { /* 浏览器端点可能还没就绪 */ }
    await sleep(300)
  }
  throw new LiveAdminError('CHROME_CDP_TIMEOUT', `headless Chrome 的 page 目标未出现（${timeoutMs}ms）。target 清单：\n${lastSeen.slice(0, 1000)}`, 1)
}

/** 导航并等加载完成；落点 origin 不对直接报错（cookie 必须落对 jar）。 */
async function gotoAndWait(session: CdpSession, url: string, expectedOrigin: string, timeoutMs = PAGE_LOAD_TIMEOUT_MS): Promise<void> {
  await session.cdp.send('Page.navigate', { url }, session.sessionId)
  await waitFor(session, '页面加载完成', timeoutMs, `document.readyState === 'complete'`, 250)
  const origin = await evaluate<string>(session, 'location.origin').catch(() => '')
  if (origin !== expectedOrigin) {
    throw new LiveAdminError('NAVIGATION_ORIGIN_MISMATCH', `页面落在 ${origin || '(未知 origin)'}，不是预期的 ${expectedOrigin}`, 1)
  }
}

// ------------------------------------------------------------------ 剪贴板

function readClipboardOnce(): string {
  try {
    const result = spawnSync('pbpaste', { encoding: 'utf8', timeout: 5000 })
    return typeof result.stdout === 'string' ? result.stdout.trim() : ''
  } catch {
    return ''
  }
}

/**
 * 「复制登录链接」+ pbpaste 拿 authorizeUrl。健壮性措施：
 * - 先读基线再点击：剪贴板里若有上一次 flow 的合法 authorizeUrl（陈旧同源链接），
 *   必须等文本「变过」才认——本 journey 每次都自己点开始铸新 flow，fresh URL
 *   一定不同于基线；基线本来不合法时，第一个合法文本即认。
 * - 轮询读取（写入是异步的），每 4 秒补一次复制点击（写系统剪贴板可能被窗口
 *   焦点/权限吞掉一次）；总预算 CLIPBOARD_TIMEOUT_MS。
 * - 剪贴板里与本次无关的内容只记「非空」，绝不回显。
 */
async function captureAuthorizeUrlFromClipboard(
  clickCopyLink: () => Promise<void>,
  expectedOrigin: string,
): Promise<string> {
  const baselineValid = clipboardAuthorizeUrl(readClipboardOnce(), expectedOrigin)
  const deadline = Date.now() + CLIPBOARD_TIMEOUT_MS
  let clicks = 0
  let sawUnrelatedContent = false
  await clickCopyLink()
  // 首次点击已覆盖剪贴板；重试点击从 4 秒后开始，不立刻连点。
  let nextClickAt = Date.now() + CLIPBOARD_RECLICK_INTERVAL_MS
  while (Date.now() < deadline) {
    const text = readClipboardOnce()
    const url = clipboardAuthorizeUrl(text, expectedOrigin)
    if (url && (baselineValid === null || url !== baselineValid)) return url
    if (!url && text) sawUnrelatedContent = true
    if (Date.now() >= nextClickAt) {
      await clickCopyLink()
      clicks += 1
      nextClickAt = Date.now() + CLIPBOARD_RECLICK_INTERVAL_MS
    }
    await sleep(CLIPBOARD_POLL_INTERVAL_MS)
  }
  throw new LiveAdminError(
    'AUTHORIZE_URL_MISSING',
    `${CLIPBOARD_TIMEOUT_MS}ms 内剪贴板没有出现新的 authorizeUrl（补了 ${clicks} 次复制点击，剪贴板${baselineValid ? '停留在上一次的 authorizeUrl（复制点击没有生效）' : sawUnrelatedContent ? '有无关内容' : '一直为空'}）`,
    1,
    '核对客户端窗口没有被最小化（navigator.clipboard 需要焦点），确认「复制登录链接」按钮在等待块下方且可点。',
  )
}

// ------------------------------------------------------------------ journey 主体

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
    `(() => { const el = document.querySelector(${JSON.stringify(LOGIN_SELECTORS.errorAlert)}); return el ? (el.textContent ?? '').trim() : '' })()`,
  ).catch(() => '')
}

export interface BrowserLoginRealOptions {
  scenario: BrowserLoginRealScenario
  /** 与 launch --admin-url 同源的 origin（已过 validateAdminUrl 生产检查）。 */
  adminOrigin: string
  evidenceDir: string
  accountProfile: string
  identifier: string
  password: string
  /** 登录结果等待预算（approve）；缺省 5 分钟。 */
  timeoutMs?: number
  /** consent 卡账号标签末四位严格断言（--strict-account-label）；缺省非空即放行。 */
  strictAccountLabel?: boolean
  clientStderrPath?: string
  /** open-external 录制文件（<实例目录>/run/open-external.jsonl）；缺省跳过录制断言（程序化调用未接线时）。 */
  openExternalLogPath?: string
}

export async function runBrowserLoginReal(
  main: CdpSession,
  chrome: CdpSession,
  options: BrowserLoginRealOptions,
): Promise<BrowserLoginRealResult> {
  const { scenario, adminOrigin, evidenceDir } = options
  const shots: string[] = []
  const timeoutMs = options.timeoutMs ?? 300_000
  const stderrTailNow = (): string => (options.clientStderrPath ? stderrTail(options.clientStderrPath) ?? '' : '')
  const countRecords = (): number => (options.openExternalLogPath ? readOpenExternalRecords(options.openExternalLogPath).length : 0)
  const fail = (code: string, message: string, extra: { hint?: string } = {}): BrowserLoginRealResult => ({
    ok: false, scenario, code, message, screenshots: shots, open_external_recorded: countRecords(), ...extra, stderrTail: stderrTailNow(),
  })

  // 已在主页/空间选择就不必登录（幂等入口）。
  const already = await evaluate<boolean>(
    main,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeHub)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)}))`,
  ).catch(() => false)
  if (already) {
    return { ok: true, scenario, screen: await whichScreen(main), screenshots: shots, account_profile: options.accountProfile, open_external_recorded: countRecords() }
  }

  // ---- 客户端侧：过前置页 → 登录卡 → 开始按钮 → 等待块（与 login.ts/browser-login.ts 同一节拍）。
  await passThroughPreScreens(main)
  try {
    await waitFor(main, '登录卡片 admin-login-step', 30000, `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)}))`, 400)
  } catch {
    await shoot(main, evidenceDir, 'browser-login-real-card-not-reached', shots)
    return fail('LOGIN_CARD_NOT_REACHED', '30 秒内登录卡片没有出现')
  }
  try {
    await waitFor(main, '浏览器开始按钮可点', 30000, `(() => {
      const start = document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserStart)});
      return Boolean(start) && !start.hasAttribute('disabled');
    })()`, 300)
  } catch {
    await shoot(main, evidenceDir, 'browser-login-real-start-unavailable', shots)
    const present = await evaluate<boolean>(
      main,
      `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserStart)}))`,
    ).catch(() => false)
    if (!present) return fail('LOGIN_CARD_NOT_REACHED', '浏览器开始按钮没有出现（配置读取未完成或卡片异常）')
    return fail('BROWSER_LOGIN_UNAVAILABLE', '浏览器登录按钮不可用（部署开关关）：' + redactSecrets(await alertText(main)).slice(0, 200))
  }
  await clickSelector(main, LOGIN_SELECTORS.browserStart, 10000)
  try {
    // 等待块出现且复制链接按钮可用（authorizeUrl 已就位、isWaiting 为真）。
    await waitFor(main, '等待块与复制链接按钮', 30000, `(() => {
      const copy = document.querySelector('[data-testid="admin-browser-login-copy-link"]');
      return Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserWaiting)})) && Boolean(copy) && !copy.hasAttribute('disabled');
    })()`, 300)
  } catch {
    await shoot(main, evidenceDir, 'browser-login-real-waiting-missing', shots)
    return fail('WAITING_BLOCK_MISSING', '点开始后等待块没有出现，或复制链接按钮不可用')
  }
  await shoot(main, evidenceDir, 'browser-login-real-waiting', shots)

  // ---- 剪贴板：authorizeUrl 必须与 --admin-origin 同源（防把确认点去别的部署）。
  let authorizeUrl: string
  try {
    authorizeUrl = await captureAuthorizeUrlFromClipboard(async () => {
      await clickSelector(main, '[data-testid="admin-browser-login-copy-link"]', 5000)
    }, adminOrigin)
  } catch (error) {
    await shoot(main, evidenceDir, 'browser-login-real-clipboard-miss', shots)
    if (error instanceof LiveAdminError) return fail(error.code, error.message, error.hint ? { hint: error.hint } : {})
    return fail('AUTHORIZE_URL_MISSING', String(error instanceof Error ? error.message : error))
  }
  console.error(`[live-admin] authorizeUrl 已从剪贴板取得（origin 一致，路径 ${new URL(authorizeUrl).pathname}）`)

  // ---- openExternal 录制断言（POO-544，approve）：客户端点开始触发的 openExternal 必须
  // 被 wrapper 拦成「录制不真开」，录制文件里出现本次 authorizeUrl。等不到 = 拦截未生效，
  // 用户日常浏览器可能已被真开，终止 journey 不让验收继续跑在泄漏路径上。
  if (options.openExternalLogPath) {
    const guardDeadline = Date.now() + OPEN_EXTERNAL_RECORD_TIMEOUT_MS
    let guardRecords = readOpenExternalRecords(options.openExternalLogPath)
    while (!openExternalRecorded(guardRecords, authorizeUrl) && Date.now() < guardDeadline) {
      await sleep(OPEN_EXTERNAL_RECORD_POLL_INTERVAL_MS)
      guardRecords = readOpenExternalRecords(options.openExternalLogPath)
    }
    if (!openExternalRecorded(guardRecords, authorizeUrl)) {
      await shoot(main, evidenceDir, 'browser-login-real-open-external-not-recorded', shots)
      return fail(
        'OPEN_EXTERNAL_NOT_RECORDED',
        `剪贴板取得 authorizeUrl 后 ${OPEN_EXTERNAL_RECORD_TIMEOUT_MS}ms 内录制文件（${options.openExternalLogPath}）没有出现同 URL 记录：wrapper 的 openExternal 拦截可能未生效`,
        { hint: '核对实例是否由本仓 launch.ts 启动（wrapper 注入 open-external guard）；查看 run/wrapper-config.json 的 open_external_log 与 run/client-stderr.log。' },
      )
    }
    console.error(`[live-admin] open-external 录制已确认（拦截生效，未真开系统浏览器）`)
  }

  // ---- headless Chrome：首次打开 authorizeUrl（未登录态也允许打开，页面出登录表单/QR 不影响）。
  try {
    await gotoAndWait(chrome, authorizeUrl, adminOrigin)
  } catch (error) {
    await shoot(chrome, evidenceDir, 'browser-login-real-chrome-goto-failed', shots)
    if (error instanceof LiveAdminError) return fail(error.code, error.message, error.hint ? { hint: error.hint } : {})
    return fail('CHROME_CDP_TIMEOUT', String(error instanceof Error ? error.message : error))
  }
  await shoot(chrome, evidenceDir, 'browser-login-real-chrome-authorize-initial', shots)

  // ---- 密码预登录：同源同页 fetch，cookie 落进本 Chrome 的 jar。body 只含
  // identifier/password（loginSchema .strict()）；组织台头才发 organization_session
  // HttpOnly cookie。响应体不回显（organization-console 的 200 体里没有 token，
  // 但失败体也只取 error 码字符串）。
  const loginOutcome = await evaluate<{ status: number; error: string }>(chrome, `(async () => {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-client': ${JSON.stringify(LOGIN_X_CLIENT)} },
      body: JSON.stringify(${JSON.stringify({ identifier: options.identifier, password: options.password })}),
    });
    let error = '';
    try {
      const body = await response.json();
      if (body && typeof body.error === 'string') error = body.error;
    } catch { /* 非 JSON 响应只留状态码 */ }
    return { status: response.status, error };
  })()`).catch((error) => ({ status: 0, error: error instanceof Error ? error.message : String(error) }))
  if (loginOutcome.status !== 200) {
    await shoot(chrome, evidenceDir, 'browser-login-real-pre-login-failed', shots)
    return fail(
      'PRE_LOGIN_FAILED',
      `密码预登录失败：HTTP ${loginOutcome.status}${loginOutcome.error ? ` ${redactSecrets(loginOutcome.error)}` : ''}（账号 ${options.accountProfile}）`,
      { hint: '核对 ~/.polo-acceptance/accounts.json 里该档案的密码与账号状态；429 是限流（等一分钟再试）。' },
    )
  }

  // ---- 重新 goto authorizeUrl：现在 consent 卡直接出现。
  try {
    await gotoAndWait(chrome, authorizeUrl, adminOrigin)
    await waitFor(chrome, 'consent 卡 desktop-login-consent-form', CONSENT_WAIT_TIMEOUT_MS, `Boolean(document.querySelector(${JSON.stringify(CONSENT_SELECTORS.consentForm)}))`, 300)
  } catch {
    await shoot(chrome, evidenceDir, 'browser-login-real-consent-missing', shots)
    const notice = await evaluate<string>(
      chrome,
      `(() => { const el = document.querySelector(${JSON.stringify(CONSENT_SELECTORS.noticeCode)}); return el ? (el.textContent ?? '').trim() : '' })()`,
    ).catch(() => '')
    return fail(
      'CONSENT_CARD_MISSING',
      notice
        ? `authorize 页没有出 consent 卡（terminal 提示码：${notice}）`
        : `${CONSENT_WAIT_TIMEOUT_MS}ms 内 consent 卡没有出现（密码 cookie 可能没落进本 Chrome 会话）`,
      { hint: notice === 'phone_auth_disabled' ? '该部署把浏览器登录关了；换真链路部署或先核对部署开关。' : '核对 --admin-origin 与 launch --admin-url 同源；看 chrome-authorize-initial 截图确认首跳状态。' },
    )
  }
  await shoot(chrome, evidenceDir, 'browser-login-real-consent-card', shots)

  // ---- 账号标识：consent 卡显示 displayName/打码手机号/username。默认「非空即放行」：
  // displayName 与档案 identifier 末四位不一致是常态（真实验收账号设了 displayName），
  // 放行并在结果 JSON 记录，stderr 提示人工核对截图；--strict-account-label 恢复旧的
  // 末四位一致断言；标签为空两种模式都失败。
  const label = await evaluate<string>(
    chrome,
    `(() => { const el = document.querySelector(${JSON.stringify(CONSENT_SELECTORS.accountLabel)}); return el ? (el.textContent ?? '').trim() : '' })()`,
  ).catch(() => '')
  const labelDecision = decideAccountLabel(label, options.identifier, options.strictAccountLabel === true)
  if (labelDecision.action === 'fail') {
    await shoot(chrome, evidenceDir, 'browser-login-real-account-label-mismatch', shots)
    return fail(
      'ACCOUNT_LABEL_MISMATCH',
      labelDecision.reason === 'strict-mismatch'
        ? `consent 卡账号标签（${redactSecrets(label) || '(空)'}）末四位与档案 identifier 不一致（--strict-account-label）；标签优先显示 displayName，若该账号设置了 displayName 请人工核对后改用人工确认路径`
        : 'consent 卡账号标签为空，无法核对账号；看 browser-login-real-consent-card 截图人工确认',
    )
  }
  const accountLabelNote: { account_label?: string; account_label_check?: 'accepted-non-matching' } =
    labelDecision.action === 'accept'
      ? { account_label: labelDecision.accountLabel, account_label_check: 'accepted-non-matching' }
      : {}
  if (labelDecision.action === 'accept') {
    console.error(
      `[live-admin] consent 卡账号标签「${redactSecrets(labelDecision.accountLabel)}」末四位与档案 identifier 不一致，默认放行（已记录进结果 JSON；--strict-account-label 可恢复严格断言）`,
    )
  }

  // ---- 点击批准/拒绝。
  try {
    await clickSelector(chrome, scenario === 'approve' ? CONSENT_SELECTORS.approveButton : CONSENT_SELECTORS.denyButton, 10000)
  } catch (error) {
    await shoot(chrome, evidenceDir, 'browser-login-real-consent-click-failed', shots)
    return fail('CONSENT_CLICK_FAILED', String(error instanceof Error ? error.message : error))
  }
  // POST 后页面跳 outcome 提示页；截图存证（2 秒善后，失败不挡）。
  await sleep(2000)
  await shoot(chrome, evidenceDir, 'browser-login-real-consent-after-click', shots)
  console.error(`[live-admin] consent 页已点击 ${scenario}`)

  // ---- 客户端侧结果。
  if (scenario === 'approve') {
    const outcome = await waitLoginOutcome(main, timeoutMs)
    if (outcome.state !== 'success') {
      await shoot(main, evidenceDir, 'browser-login-real-approve-failed', shots)
      if (outcome.text === '__timeout__') {
        return fail('LOGIN_TIMEOUT', `${timeoutMs}ms 内登录没有完成（批准已提交，客户端轮询未收敛）`)
      }
      return fail('LOGIN_REJECTED', `登录被拒绝：${redactSecrets(outcome.text)}`)
    }
    let screen: 'home' | 'space-select' | 'other' = 'other'
    const settleDeadline = Date.now() + 30000
    while (Date.now() < settleDeadline) {
      screen = await whichScreen(main)
      if (screen !== 'other') break
      await sleep(500)
    }
    await shoot(main, evidenceDir, 'browser-login-real-success', shots)
    return { ok: true, scenario, screen, screenshots: shots, account_profile: options.accountProfile, open_external_recorded: countRecords(), ...accountLabelNote }
  }

  // deny：登录卡回到开始态并出现拒绝文案（客户端轮询感知 flow 被拒）。
  try {
    const text = await waitFor<string>(main, '拒绝文案 alert', DENIED_WAIT_TIMEOUT_MS, `(() => {
      const el = document.querySelector(${JSON.stringify(LOGIN_SELECTORS.errorAlert)});
      const t = el ? (el.textContent ?? '').trim() : '';
      return (t && new RegExp(${JSON.stringify(DENIED_PATTERN)}).test(t)) ? t : '';
    })()`, 300)
    await shoot(main, evidenceDir, 'browser-login-real-denied', shots)
    await waitFor(main, '开始按钮回到登录卡', 10000, `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserStart)}) && !document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserWaiting)}))`, 300)
    // deny 收尾断言（POO-544）：录制文件必须恰有 1 条与本次 authorizeUrl 一致的记录——
    // 整场 journey 里客户端只应触发一次 openExternal，且被 wrapper 录下而非真开。
    if (options.openExternalLogPath) {
      const denyCheck = checkDenyOpenExternalRecord(readOpenExternalRecords(options.openExternalLogPath), authorizeUrl)
      if (!denyCheck.ok) {
        await shoot(main, evidenceDir, 'browser-login-real-open-external-record-mismatch', shots)
        return fail('OPEN_EXTERNAL_RECORD_MISMATCH', denyCheck.reason)
      }
    }
    return { ok: true, scenario, screen: 'login-card', screenshots: shots, account_profile: options.accountProfile, alertText: text, open_external_recorded: countRecords(), ...accountLabelNote }
  } catch {
    await shoot(main, evidenceDir, 'browser-login-real-denied-missing', shots)
    return fail('DENIED_COPY_MISSING', `deny 后没有出现拒绝文案（锚：${DENIED_PATTERN}）；alert：${redactSecrets(await alertText(main)).slice(0, 200)}`)
  }
}

// ------------------------------------------------------------------ CLI 入口

async function main(): Promise<void> {
  let clientStderrPath: string | null = null
  let chromeHandle: HeadlessChromeHandle | null = null
  let chromeCdp: CdpClient | null = null
  try {
    const argv = process.argv.slice(2)
    const getArg = (name: string): string | undefined => {
      const index = argv.indexOf(name)
      return index >= 0 ? argv[index + 1] : undefined
    }
    const hasArg = (name: string): boolean => argv.includes(name)

    // 场景与账号角色。
    const scenarioArg = getArg('--scenario') ?? 'approve'
    if (scenarioArg !== 'approve' && scenarioArg !== 'deny') {
      throw new LiveAdminError('USAGE_ERROR', `--scenario 只收 approve/deny，收到：${scenarioArg}`, 2)
    }
    const scenario = scenarioArg as BrowserLoginRealScenario
    // TODO(POO-430 follow-up)：短信验证码预登录（--sms-bearer，polo-admin 仓
    // scripts/run-phone-auth-e2e.ts 起的 provider，/sms/latest 带 bearer）。参数先
    // 预留在用法层，实现落地前显式拒绝，避免误以为已生效。
    if (hasArg('--sms-bearer')) {
      throw new LiveAdminError('USAGE_ERROR', '--sms-bearer 已预留但尚未实现：本 journey 目前只支持密码预登录（--account-role + accounts.json）', 2)
    }
    const accountRole = getArg('--account-role') ?? ''
    if (accountRole !== 'enterprise' && accountRole !== 'personal') {
      throw new LiveAdminError('USAGE_ERROR', `--account-role 必须是 enterprise 或 personal，收到：${accountRole || '(缺省)'}`, 2)
    }
    // 账号标签严格断言开关：默认「非空即放行」（displayName 账号不再误报 ACCOUNT_LABEL_MISMATCH）。
    const strictAccountLabel = hasArg('--strict-account-label')

    const repoRoot = resolve(getArg('--repo-root') ?? resolve(import.meta.dir, '..', '..', '..', '..'))

    // admin-origin：http(s) + 生产主机名硬检查（复用 launch 的 validateAdminUrl）。
    const adminOriginArg = getArg('--admin-origin') ?? ''
    if (!adminOriginArg) {
      throw new LiveAdminError('USAGE_ERROR', 'browser-login-real.ts 需要 --admin-origin <与 launch --admin-url 同源>', 2)
    }
    const adminOrigin = validateAdminUrl(adminOriginArg, repoRoot).origin

    // 证据目录：与 launch/login 同一规则，不得落在工作树内。
    const evidenceDir = getArg('--evidence-dir') ?? process.env.POLO_ACCEPTANCE_EVIDENCE_DIR
    if (!evidenceDir) {
      throw new LiveAdminError('USAGE_ERROR', 'browser-login-real.ts 需要 --evidence-dir（或环境变量 POLO_ACCEPTANCE_EVIDENCE_DIR）', 2)
    }
    const dir = resolve(evidenceDir)
    assertOutsideRepo(dir, repoRoot, '证据目录')
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    // 实例会话：与 browser-login.ts 同一套核对（marker / pid / 命令行 / 调试端口）。
    const instance = Number.parseInt(getArg('--instance') ?? process.env.POLO_LIVE_ADMIN_INSTANCE ?? '907', 10)
    const instanceRoot = getArg('--instance-root')
    const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
    const sessionFile = join(instanceDir, 'session.json')
    clientStderrPath = join(instanceDir, 'run', 'client-stderr.log')
    if (!existsSync(sessionFile)) {
      throw new LiveAdminError('SESSION_NOT_RUNNING', `没有会话文件：${sessionFile}`, 1, '先跑 launch.ts --admin-url <真实地址>。')
    }
    const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
    if (!session.marker || session.marker !== join(instanceDir, 'run', 'launch-wrapper.cjs')) {
      throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
    }
    // open-external 录制文件（POO-544）：wrapper 把客户端的 shell.openExternal 拦成录制不真开，
    // journey 据此断言用户日常浏览器零新页。
    const openExternalLogPath = join(instanceDir, 'run', OPEN_EXTERNAL_LOG_BASENAME)
    const pidAlive = (() => { try { process.kill(session.pid, 0); return true } catch { return false } })()
    if (!pidAlive) throw new LiveAdminError('SESSION_NOT_RUNNING', `客户端进程不在了（pid ${session.pid}）`, 1)
    if (!commandLineOf(session.pid).includes(session.marker)) {
      throw new LiveAdminError('SESSION_NOT_RUNNING', `进程 ${session.pid} 的命令行不带本实例标记（${session.marker}）`, 1)
    }
    if (session.admin_url_source === 'fake-admin') {
      throw new LiveAdminError('NOT_REAL_ADMIN', '该实例是假服务模式；真链路 journey 只对 launch.ts --admin-url 起的实例有意义', 2, '假服务实例用 browser-login.ts。')
    }
    const sessionOrigin = new URL(session.admin_url).origin
    if (sessionOrigin !== adminOrigin) {
      throw new LiveAdminError('ADMIN_ORIGIN_MISMATCH', `--admin-origin（${adminOrigin}）与实例 admin_url（${sessionOrigin}）不同源`, 2, 'authorizeUrl 出自实例的 admin 服务；两者必须同源。')
    }
    const wsProbe = await fetchBrowserWsUrl(session.debug_port, 3000).catch(() => null)
    if (!wsProbe) throw new LiveAdminError('SESSION_NOT_RUNNING', `调试端口 ${session.debug_port} 连不上`, 1)

    // 账号档案：0600 检查与秘密安全错误信息都在 loadAccountProfile 里；密码只进
    // evaluate 表达式（CDP 错误出口统一 redactSecrets），标识与密码都登记为秘密，
    // 绝不进日志/证据/结果 JSON（结果只给 account_profile）。
    const account = await loadAccountProfile(accountRole, getArg('--accounts-file'))
    registerSecret(account.password)
    registerSecret(account.identifier)

    const timeoutMsRaw = getArg('--timeout-ms')
    const timeoutMs = timeoutMsRaw === undefined ? undefined : Number.parseInt(timeoutMsRaw, 10)
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new LiveAdminError('USAGE_ERROR', `--timeout-ms 必须是正整数，收到：${timeoutMsRaw}`, 2)
    }
    const chromeDebugPortRaw = getArg('--chrome-debug-port')
    const chromeDebugPort = chromeDebugPortRaw === undefined ? 0 : Number.parseInt(chromeDebugPortRaw, 10)
    if (!Number.isFinite(chromeDebugPort) || chromeDebugPort < 0 || chromeDebugPort > 65535) {
      throw new LiveAdminError('USAGE_ERROR', `--chrome-debug-port 必须是 0..65535，收到：${chromeDebugPortRaw}`, 2)
    }
    const chromeBinary = getArg('--chrome-binary') ?? CHROME_DEFAULT_BINARY
    if (!existsSync(chromeBinary)) {
      throw new LiveAdminError('CHROME_BINARY_MISSING', `Chrome 可执行文件不存在：${chromeBinary}`, 1, '用 --chrome-binary 指向本机 Chrome（或 Chromium）可执行文件。')
    }

    // 连客户端主窗口。
    const cdp = await CdpClient.connect(session.cdp_ws_url)
    try {
      const mainSession = await attachMainWindow(cdp)

      // 起独立 headless Chrome 并附着它的 page。
      console.error(`[live-admin] 启动 headless Chrome（remote-debugging-port=${chromeDebugPort}，user-data-dir 每次新建）`)
      chromeHandle = await launchHeadlessChrome({ binary: chromeBinary, debugPort: chromeDebugPort })
      chromeCdp = await CdpClient.connect(chromeHandle.wsUrl)
      const chromeSession = await attachChromePage(chromeCdp)

      const result = await runBrowserLoginReal(mainSession, chromeSession, {
        scenario,
        adminOrigin,
        evidenceDir: dir,
        accountProfile: accountRole,
        identifier: account.identifier,
        password: account.password,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        strictAccountLabel,
        clientStderrPath,
        openExternalLogPath,
      })
      writeFileSync(join(dir, `browser-login-real-${scenario}-result.json`), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = result.ok ? 0 : 1
    } finally {
      chromeCdp?.close()
      if (chromeHandle) {
        await killChrome(chromeHandle.child)
        rmSync(chromeHandle.userDataDir, { recursive: true, force: true })
      }
      cdp.close()
    }
  } catch (error) {
    // Chrome 清理不进 catch（finally 已覆盖）；这里只兜 LiveAdminError 与意外异常。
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
