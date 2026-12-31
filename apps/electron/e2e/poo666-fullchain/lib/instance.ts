/**
 * POO-666 — 隔离实例包装：launchIsolatedClient（--seed-connectors）/ 停止 / Polo 登录腿
 * （自己驾驭选空间步，不让通用预览循环抢先确认默认项）/ 读 session.json 取 CDP。
 *
 * 红线：只走 launch.ts 起/停（隔离三项 + openExternal 录制都在 wrapper 里），不用
 * `bun run electron:dev`；stop 不带 purge（回采要发生）。
 *
 * 登录为什么不直接调 login.ts 的 loginWithBrowser：它的 passThroughPreScreens 会把
 * `product-space-select-confirm` 当「继续」类按钮优先点掉（login.ts:119 的候选序），
 * 默认空间就在那一刻被确认，夹具空间的硬核对失去抓手。本模块用同一批导出件
 * （LOGIN_SELECTORS / waitLoginOutcome / whichScreen）自组循环：空间选择页一出现即停，
 * 交 ensureSpace 按夹具 spaceId 选中再确认。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  LiveAdminError,
  loadAccountProfile,
  resolveInstanceDir,
  validateAdminUrl,
  launchIsolatedClient,
  stopIsolatedClient,
  type LaunchResult,
  type SessionInfo,
  type StopResult,
} from '../../live-admin/launch.ts'
import {
  CdpClient,
  attachMainWindow,
  clickAt,
  evaluate,
  fetchBrowserWsUrl,
  registerSecret,
  sleep,
  waitFor,
  type CdpSession,
} from '../../live-admin/cdp.ts'
import { LOGIN_SELECTORS, waitLoginOutcome } from '../../live-admin/login.ts'
import { ensureSpace } from './polo-drive.ts'

export interface StartInstanceOptions {
  instance: number
  instanceRoot: string
  /** staging 地址（validateAdminUrl 拒绝生产主机）；与 fakeAdmin 二选一。 */
  adminUrl?: string
  fakeAdmin?: boolean
  accountProfile: string
  evidenceDir?: string
  repoRoot?: string
}

export interface StartedInstance {
  launch: LaunchResult
  session: SessionInfo
  instanceDir: string
}

/** 起隔离实例（--seed-connectors 播两份夹具：身份① + 授权窗登录态②）。 */
export async function startSeededInstance(opts: StartInstanceOptions): Promise<StartedInstance> {
  const launch = await launchIsolatedClient({
    seedConnectors: true,
    instance: opts.instance,
    instanceRoot: opts.instanceRoot,
    adminUrl: opts.adminUrl,
    fakeAdmin: opts.fakeAdmin,
    accountProfile: opts.accountProfile,
    evidenceDir: opts.evidenceDir,
    repoRoot: opts.repoRoot,
  })
  const repoRoot = opts.repoRoot ?? join(import.meta.dir, '..', '..', '..', '..')
  const instanceDir = resolveInstanceDir(repoRoot, opts.instance, opts.instanceRoot)
  const session = readSessionInfo(instanceDir)
  return { launch, session, instanceDir }
}

/** 读 session.json 并按 launch 同规核对 marker（损坏/被改短的会话文件不能用来定位实例）。 */
export function readSessionInfo(instanceDir: string): SessionInfo {
  const sessionFile = join(instanceDir, 'session.json')
  if (!existsSync(sessionFile)) {
    throw new LiveAdminError('SESSION_NOT_RUNNING', `没有会话文件：${sessionFile}`, 1, '先跑 launch。')
  }
  const session = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
  if (!session.marker || session.marker !== join(instanceDir, 'run', 'launch-wrapper.cjs')) {
    throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
  }
  return session
}

/** 连主窗口 CDP（复用 live-admin/cdp 的正向识别：标题「Polo AI」优先）。 */
export async function connectMain(session: SessionInfo): Promise<{ cdp: CdpClient; main: CdpSession }> {
  const probe = await fetchBrowserWsUrl(session.debug_port, 5000).catch(() => null)
  if (!probe) throw new LiveAdminError('SESSION_NOT_RUNNING', `调试端口 ${session.debug_port} 连不上`, 1)
  const cdp = await CdpClient.connect(session.cdp_ws_url)
  const main = await attachMainWindow(cdp)
  return { cdp, main }
}

/** 停实例（不带 purge：回采要发生；夹具①防覆盖核对在 stop 之后做）。 */
export async function stopInstance(opts: { instance: number; instanceRoot: string; repoRoot?: string }): Promise<StopResult> {
  return await stopIsolatedClient({
    instance: opts.instance,
    instanceRoot: opts.instanceRoot,
    purge: false,
    repoRoot: opts.repoRoot,
  })
}

// ---------------------------------------------------------------------------
// Polo 登录腿（自组循环；空间选择页不代确认）
// ---------------------------------------------------------------------------

/** 前置页「继续」类按钮（与 login.ts 的 CONTINUE_PATTERN 同表，但排除空间确认键）。 */
const CONTINUE_PATTERN = '继续|开始|下一步|跳过|知道了|完成|进入|确认|Continue|Start|Skip|Get started|Done|Next|Enter|Confirm'
const LANGUAGE_PATTERN = '中文|English|日本語|한국어|Français|Deutsch|Español|Português|Русский|繁體中文'

export interface PoloLoginOutcome {
  screen: 'home' | 'space-select'
  spaceHandled: boolean
  spaceDetail: string
  screenshots: string[]
}

export interface PoloLoginOptions {
  /** 夹具账号记录的 spaceId（空间硬核对锚点；必填）。 */
  fixtureSpaceId: string
  timeoutMs?: number
  /** 假服务实例：决策端点自动批准（复用 login.ts 的 fake-auto 路径要件）。 */
  fakeAdminOrigin?: string
  /** 真实地址实例：走 browser-login-real 的 approve journey（验收浏览器入口，browser.json 照常产出）。 */
  realAuto?: { accountProfile: string; repoRoot: string; adminUrl: string; evidenceDir: string; instanceDir: string; clientStderrPath?: string }
}

/**
 * Polo 登录腿总入口。真实地址实例走 browser-login-real（全自动 approve）；
 * 假服务实例走本地自组循环。两条路都汇到「空间硬核对」：space-select 页出现时
 * 按 fixtureSpaceId 选中再确认，选不了=SPACE_MISMATCH（调用方退 2）。
 */
export async function runPoloLogin(
  args: { session: SessionInfo; main: CdpSession },
  opts: PoloLoginOptions,
): Promise<PoloLoginOutcome> {
  const { session, main } = args
  if (opts.realAuto) {
    const account = await loadAccountProfile(opts.realAuto.accountProfile)
    registerSecret(account.password)
    registerSecret(account.identifier)
    const { runBrowserLoginRealJourney } = await import('../../live-admin/browser-login-real.ts')
    const result = await runBrowserLoginRealJourney(
      { cdp_ws_url: session.cdp_ws_url },
      {
        instanceDir: opts.realAuto.instanceDir,
        scenario: 'approve',
        adminOrigin: validateAdminUrl(opts.realAuto.adminUrl, opts.realAuto.repoRoot).origin,
        evidenceDir: opts.realAuto.evidenceDir,
        accountProfile: opts.realAuto.accountProfile,
        identifier: account.identifier,
        password: account.password,
        clientStderrPath: opts.realAuto.clientStderrPath,
      },
    )
    if (!result.ok) {
      throw new LiveAdminError('POLO_LOGIN_FAILED', `Polo 登录失败：${result.code} ${result.message}`, 1)
    }
  }
  // 本地自组循环（假服务实例，或 real-auto journey 完成后的落点推进）：空间选择页
  // 一出现即停（绝不点 product-space-select-confirm 抢默认项）。
  const already = await evaluate<boolean>(main,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeHub)}) || document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)}))`).catch(() => false)
  if (!already) await passPreScreensNoSpaceConfirm(main)
  await driveLoginCardIfPresent(main, opts.fakeAdminOrigin)
  // 空间硬核对（polo-drive.ensureSpace）。
  const space = await ensureSpace(main, opts.fixtureSpaceId, opts.timeoutMs ?? 120_000)
  if (!space.ok) {
    throw new LiveAdminError('SPACE_MISMATCH', space.detail, 2)
  }
  const screen = space.screen === 'home' ? 'home' : 'space-select'
  return { screen, spaceHandled: true, spaceDetail: space.detail, screenshots: [] }
}

/**
 * 前置页循环（login.ts passThroughPreScreens 的空间安全变体）：点「继续/语言」类
 * 按钮，但候选里**不含** product-space-select-confirm；空间选择页或登录卡出现即返回。
 */
async function passPreScreensNoSpaceConfirm(main: CdpSession): Promise<string[]> {
  const seen: string[] = []
  let handled = 0
  let idle = 0
  while (handled < 8 && idle < 6) {
    const done = await evaluate<boolean>(main, `(() => {
      if (document.querySelector(${JSON.stringify(LOGIN_SELECTORS.spaceSelectScreen)})) return true;
      if (document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)})) return true;
      if (document.querySelector(${JSON.stringify(LOGIN_SELECTORS.homeHub)})) return true;
      return false;
    })()`).catch(() => true)
    if (done) return seen
    const clicked = await evaluate<{ x: number; y: number; label: string } | null>(main, `(() => {
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const nodes = [...document.querySelectorAll('button,[role="button"],[role="option"],[role="radio"],[role="menuitem"]')].filter(visible);
      const cont = new RegExp(${JSON.stringify(CONTINUE_PATTERN)}, 'i');
      const lang = new RegExp(${JSON.stringify(LANGUAGE_PATTERN)});
      const label = (el) => (el.textContent ?? '').trim();
      // 与 login.ts 的差异：没有 product-space-select-confirm 优先项——空间确认永远不在这条路上点。
      const el = nodes.find((x) => label(x).length < 16 && cont.test(label(x)))
        ?? nodes.find((x) => label(x).length < 16 && lang.test(label(x)));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: label(el).slice(0, 24) };
    })()`).catch(() => null)
    if (clicked) {
      await clickAt(main, clicked.x, clicked.y)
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

/** 登录卡驱动（假服务实例）：等开始按钮可点 → 点 → 等等待块 → 等登录结果。 */
async function driveLoginCardIfPresent(main: CdpSession, fakeAdminOrigin?: string): Promise<void> {
  const cardPresent = await evaluate<boolean>(main,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.loginStep)}))`).catch(() => false)
  if (!cardPresent) return
  await waitFor(main, '浏览器开始按钮可点', 30_000, `(() => {
    const start = document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserStart)});
    return Boolean(start) && !start.hasAttribute('disabled');
  })()`, 300)
  await import('../../live-admin/cdp.ts').then((m) => m.clickSelector(main, LOGIN_SELECTORS.browserStart, 10_000))
  await waitFor(main, '浏览器等待块', 30_000,
    `Boolean(document.querySelector(${JSON.stringify(LOGIN_SELECTORS.browserWaiting)}))`, 300)
  // 假服务：决策端点扮演用户确认。
  if (fakeAdminOrigin) {
    const { pendingFlowIds, waitForPendingFlow, decide } = await import('../../live-admin/browser-login-driver.ts')
    const flow = await waitForPendingFlow(fakeAdminOrigin, { exclude: await pendingFlowIds(fakeAdminOrigin) })
    await decide(fakeAdminOrigin, flow.flowId, 'approve')
  }
  const outcome = await waitLoginOutcome(main, 300_000)
  if (outcome.state !== 'success') {
    throw new LiveAdminError('POLO_LOGIN_FAILED', `Polo 登录未完成：${outcome.text.slice(0, 120)}`, 1)
  }
}

// ---------------------------------------------------------------------------
// 夹具账号记录（空间核对锚点的来源）
// ---------------------------------------------------------------------------

/** 夹具账号记录 = <夹具根>/<平台>/config/connectors/<accountId>.json（ConnectorStoreFile）。 */
export function readFixtureSpaceId(
  fixtureConnectorsDir: string,
): { spaceId: string; accountId: string } | null {
  if (!existsSync(fixtureConnectorsDir)) return null
  for (const entry of readdirSync(fixtureConnectorsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    try {
      const parsed = JSON.parse(readFileSync(join(fixtureConnectorsDir, entry.name), 'utf8')) as {
        spaces?: Record<string, unknown>
      }
      const spaceIds = Object.keys(parsed.spaces ?? {})
      if (spaceIds.length > 0) return { spaceId: spaceIds[0]!, accountId: entry.name.replace(/\.json$/, '') }
    } catch { /* 坏文件跳过 */ }
  }
  return null
}
