/**
 * POO-666 — 旅程脚本步的真实实现（state.ts 的 deps 供给方）。判定全部落代码：
 * 每步把领域判定折成 CheckRecord；失败即具名红检查或 stop 语义退出，不静默。
 *
 * CDP 上下文按需重连：`next` 每次调用可能来自新进程（Agent 每轮之后回跑 next），
 * 游标之前的步骤绝不重做，连接从 session.json 现读。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execSync } from 'node:child_process'
import { LiveAdminError, resolveInstanceDir } from '../../live-admin/launch.ts'
import { connectorCliPathFor, resolveConnectorIdentitiesDir } from '../../live-admin/connector-identity-paths.ts'
import { clickAt, evaluate, listTargets, sleep, type CdpClient, type CdpSession } from '../../live-admin/cdp.ts'
import { isWow2Self, runPreflight } from '../../../../../scripts/e2e-preflight.ts'
import {
  attachAuthWindow,
  authPageFn,
  classifyAuthPage,
  isAuthWindowUrl,
  stabilityHolds,
  waitAuthWindowGone,
} from './auth-window-drive.ts'
import {
  clickConnectPlus,
  disconnectInProduct,
  openConnectorsPage,
  readCardStatus,
} from './polo-drive.ts'
import {
  connectMain,
  readSessionInfo,
  readFixtureSpaceId,
  runPoloLogin,
  startSeededInstance,
  stopInstance,
} from './instance.ts'
import {
  assistantReplyAfterNeedle,
  connectDiagVerdict,
  countAssistantRepliesAfterNeedle,
  findFeishuRow,
  findUserNeedleHit,
  listSessionFiles,
  locateSessionImage,
  matchOutboundForReply,
  readConnectorRows,
  readDiagEvents,
  readOutboundLog,
  readOutboundLogAcrossWorkspaces,
  readSessionRecords,
  reactionDiagNotes,
} from './polo-evidence.ts'
import { runAuthStatusJson, verifyIdentityHome } from './identity.ts'
import {
  DELETE_CONFIRM_WORDS,
  DISABLE_CONFIRM_WORDS,
  adminPageFn,
  appIdFromAuthUrl,
  assertDeletable,
  diffAppLists,
  tenantMatches,
  threeSourceMatch,
  type AdminApp,
} from './feishu-admin-cleanup.ts'
import {
  CONNECT_SETTLE_TIMEOUT_MS,
  MARKER_PREFIX,
  T1_NEEDLE,
  T1_TEXT,
  T2_EXPECTED_CONTAINS,
  T2_NEEDLE,
  T2_TEXT,
  T3_EXPECTED_CONTAINS,
  T3_NEEDLE,
  T3_TEXT,
  T4_EXPECTED_CONTAINS,
  T4_NEEDLE,
  T4_TEXT,
  botName,
  fullMarker,
  needleOf,
  prefillLooksLikePoloAi,
} from './naming.ts'
import {
  analyzeReactionTimeline,
  botReplyAfter,
  firstLineHasSourceLine,
  inputPlan,
  pageFn,
  parseChatSnapshot,
  parseRecording,
  quoteIsPrefixOf,
} from './feishu-web-recipes.ts'
import {
  appendChecks,
  ensureEvidenceDirs,
  evidencePaths,
  initialState,
  latestChecks,
  nextStep,
  readCreatedApp,
  readChecksLog,
  saveState,
  writeCreatedApp,
  type CreatedAppRecord,
  type JourneyDeps,
  type JourneyState,
  type ScriptStepOutcome,
  type StepDef,
} from './state.ts'
import { makeCheck, settleChecks, writeReport, writeResults, type CheckRecord } from './checks.ts'

export interface JourneyOptions {
  repoRoot: string
  evidenceDir: string
  instance: number
  instanceRoot: string
  adminUrl: string
  accountProfile: string
  /** ACC-02 固定验收机器人显示名（选已有路必填）。 */
  fixedBot?: string
  /** 飞书租户后台域（H01 租户域核对；缺省 zhihui-ai.feishu.cn）。 */
  adminBase: string
  /**
   * 只跑到指定步骤号即收口（preflight 子命令＝'01'：建 run + 预检，不自动起实例；
   * next 不传＝一路跑到 handoff 或终点）。
   */
  stopAfterStepNum?: string
}

interface RuntimeCtx {
  cdp: CdpClient
  main: CdpSession
  instanceDir: string
  configDir: string
}

type Handoff = ReturnType<JourneyDeps['buildHandoff']>

// ---------------------------------------------------------------------------
// 旅程依赖（每次 makeJourneyDeps 一个闭包；跨 next 进程按需重连）
// ---------------------------------------------------------------------------

export function makeJourneyDeps(opts: JourneyOptions): JourneyDeps {
  let ctx: RuntimeCtx | null = null

  const runtime = async (): Promise<RuntimeCtx> => {
    if (ctx) return ctx
    const instanceDir = resolveInstanceDir(opts.repoRoot, opts.instance, opts.instanceRoot)
    const session = readSessionInfo(instanceDir)
    const connected = await connectMain(session)
    ctx = { ...connected, instanceDir, configDir: join(instanceDir, 'config') }
    return ctx
  }

  /**
   * U8 校准（run1b 实证）：渲染进程 reload 会替换页面 target——进程内旧 main 会话
   * 死亡（eval 恒 false/抛错），必须按 session.json 重连。长脚本步（select-existing）
   * 在 reload 自愈后调用。
   */
  const reattachMain = async (): Promise<void> => {
    const instanceDir = resolveInstanceDir(opts.repoRoot, opts.instance, opts.instanceRoot)
    const session = readSessionInfo(instanceDir)
    const connected = await connectMain(session)
    ctx = { ...connected, instanceDir, configDir: join(instanceDir, 'config') }
  }

  const evalOn = async (session: CdpSession, source: string): Promise<Record<string, unknown>> =>
    await evaluate<Record<string, unknown>>(session, source).catch((error: unknown) => ({
      ok: false,
      failedAt: 'evaluate_threw',
      detail: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    }))

  const mainTargetId = async (): Promise<string | null> => {
    const { cdp } = await runtime()
    const targets = await listTargets(cdp)
    const mine = targets.find((t) => t.type === 'page' && /renderer\/index\.html/.test(t.url))
    return mine?.targetId ?? null
  }

  const bundledCliPath = (): string => connectorCliPathFor(opts.repoRoot)

  const fail = (exitCode: 0 | 1 | 2 | 3 | 5, detail: string, needUser?: string, checks: CheckRecord[] = []): ScriptStepOutcome => ({
    checks,
    stop: { exitCode, detail, ...(needUser ? { needUser } : {}) },
  })

  const recordChecks = (checks: CheckRecord[]): void => {
    appendChecks(evidencePaths(opts.evidenceDir), checks)
  }

  // ------------------------------------------------------------------
  // 步骤 01 preflight：预检全部项（POO-680 起含首项 wow2-host；--require-feishu-fullchain）
  // ＋夹具①备份（防覆盖三步①）
  // ------------------------------------------------------------------

  const stepPreflight = async (state: JourneyState): Promise<ScriptStepOutcome> => {
    const paths = evidencePaths(opts.evidenceDir)
    const report = await runPreflight({
      instanceRoot: opts.instanceRoot,
      worktree: opts.repoRoot,
      requireFeishuFullchain: true,
      ports: [],
      requireModels: [],
      // POO-680 U1：执行位（wow2-host）由起跑位预检裁决；旅程侧注入良性 stub——
      // 注入探针自身不产生 blocked（FORCE/旋钮口径仍按整体判定）；但按自识别口径
      // 如实记录执行位（在 wow2 上跑旅程记录 wow2(self)，preflight.json 不出现失实的 local）。
      wow2Host: async () =>
        isWow2Self()
          ? {
              host: 'wow2',
              detail: 'host=wow2(self) probe skipped=旅程侧自识别口径（执行位由起跑位预检裁决，本旅程不重复探测）',
            }
          : {
              host: 'local',
              detail: 'host=local fallback=旅程侧良性 stub（执行位由起跑位预检裁决，本旅程不重复探测）',
            },
    })
    writeFileSync(paths.preflightFile, `${JSON.stringify(report.items, null, 2)}\n`, { mode: 0o600 })
    const blocked = report.items.filter((i) => i.status === 'blocked')
    const fixtureConnectors = join(resolveConnectorIdentitiesDir(), 'feishu', 'config', 'connectors')
    // 夹具①防覆盖三步之①：preflight 阶段把夹具①整树备份到 E/fixture-backup/，
    // 并用随包 CLI 实跑夹具作用域目录记下 appId（三步②的比对基准）。
    let backupOk = false
    let fixtureAppId: string | null = null
    if (existsSync(fixtureConnectors)) {
      try {
        // 幂等备份：先删旧备份树再拷（夹具树 0700，往已存在的旧备份上覆盖拷会 EACCES）。
        const backupDest = join(paths.fixtureBackupDir, 'config-connectors')
        rmSync(backupDest, { recursive: true, force: true })
        cpSync(fixtureConnectors, backupDest, { recursive: true })
        const scopeRoot = join(fixtureConnectors, 'feishu-home')
        if (existsSync(scopeRoot)) {
          const first = readdirSync(scopeRoot, { withFileTypes: true }).find((e) => e.isDirectory())
          if (first) fixtureAppId = runAuthStatusJson(bundledCliPath(), join(scopeRoot, first.name)).appId
        }
        writeFileSync(join(paths.fixtureBackupDir, 'fixture-appid.json'),
          `${JSON.stringify({ fixtureAppId, backedUpAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 })
        backupOk = true
      } catch { backupOk = false }
    }
    const checks: CheckRecord[] = [
      makeCheck('01', 'preflight_items', blocked.length === 0,
        blocked.length === 0 ? '预检全部通过（含首项 wow2-host 与 --require-feishu-fullchain 追加判定）' : `预检 blocked：${blocked.map((b) => `${b.id}（${b.detail.slice(0, 80)}）`).join('；')}`,
        ['preflight.json']),
      makeCheck('01', 'fixture_backup_made', backupOk,
        backupOk ? `夹具①已备份（${fixtureConnectors}）；夹具 appId=${fixtureAppId ?? '读不出'}` : '夹具①备份失败或夹具不存在（新建路前置）',
        ['fixture-backup/fixture-appid.json']),
    ]
    const fixture = backupOk ? readFixtureSpaceId(fixtureConnectors) : null
    if (blocked.length > 0 || !backupOk || !fixture) {
      return fail(2, `前置不满足：${blocked.map((b) => b.id).join('、') || (fixture ? '夹具备份失败' : '夹具账号记录读不出 spaceId')}——未起任何东西`, undefined, checks)
    }
    // 空间核对锚点与夹具 appId 落证据，后续步骤读它。
    state.instance = { ...state.instance, instanceRoot: opts.instanceRoot, adminUrl: opts.adminUrl, accountProfile: opts.accountProfile }
    saveState(paths, state)
    writeFileSync(join(paths.feishuDir, 'fixture-space.json'),
      `${JSON.stringify({ ...fixture, fixtureAppId }, null, 2)}\n`, { mode: 0o600 })
    return { checks }
  }

  // ------------------------------------------------------------------
  // 步骤 02 instance-up：起（--seed-connectors）→ 登录 → 空间硬核对 → 连接器页 → 烧播种
  // ------------------------------------------------------------------

  const stepInstanceUp = async (): Promise<ScriptStepOutcome> => {
    const paths = evidencePaths(opts.evidenceDir)
    const fixtureRaw = readFileSync(join(paths.feishuDir, 'fixture-space.json'), 'utf8')
    const fixture = JSON.parse(fixtureRaw) as { spaceId: string; accountId: string }
    let started
    try {
      started = await startSeededInstance({
        instance: opts.instance,
        instanceRoot: opts.instanceRoot,
        adminUrl: opts.adminUrl,
        accountProfile: opts.accountProfile,
        evidenceDir: opts.evidenceDir,
        repoRoot: opts.repoRoot,
      })
    } catch (error) {
      const code = error instanceof LiveAdminError ? error.code : 'LAUNCH_FAILED'
      return fail(2, `起实例失败（${code}）：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`)
    }
    const checks: CheckRecord[] = [
      makeCheck('02', 'instance_seeded_started', true,
        `实例 ${opts.instance} 已起（seeded=${started.launch.seeded_connectors.join('、')}；授权窗分区=${started.launch.seeded_auth_partitions.map((p) => `${p.platform}:${p.seeded}`).join('、')}）`),
    ]
    const { cdp, main } = await connectMain(started.session)
    ctx = { cdp, main, instanceDir: started.instanceDir, configDir: join(started.instanceDir, 'config') }
    let login
    try {
      login = await runPoloLogin({ session: started.session, main }, {
        fixtureSpaceId: fixture.spaceId,
        realAuto: {
          accountProfile: opts.accountProfile,
          repoRoot: opts.repoRoot,
          adminUrl: opts.adminUrl,
          evidenceDir: opts.evidenceDir,
          instanceDir: started.instanceDir,
          clientStderrPath: join(started.instanceDir, 'run', 'client-stderr.log'),
        },
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const needUser = msg.includes('auth_window_login') ? 'auth_window_login' : undefined
      const exitCode = msg.includes('SPACE_MISMATCH') ? 2 : 3
      return fail(exitCode, `Polo 登录失败：${msg.slice(0, 200)}`, needUser,
        [...checks, makeCheck('02', 'polo_login_ok', false, msg.slice(0, 200)), makeCheck('02', 'space_match', msg.includes('SPACE_MISMATCH') ? false : null, msg.slice(0, 200))])
    }
    checks.push(makeCheck('02', 'polo_login_ok', true, login.spaceDetail))
    checks.push(makeCheck('02', 'space_match', true, `空间硬核对：${login.spaceDetail}`))
    await openConnectorsPage(main)
    const bootCard = await readCardStatus(main)
    checks.push(makeCheck('02', 'boot_state_recorded', bootCard.status !== 'missing', `开机卡状态=${bootCard.status}`))
    if (bootCard.status === 'connected') {
      // 新建路起步：产品内断开烧掉播种身份（全新身份目录起步；2 小时内断开不触发令牌刷新）。
      const r = await disconnectInProduct(main)
      const after = await readCardStatus(main)
      checks.push(makeCheck('02', 'seed_fixture_burned', r.ok && after.status === 'idle',
        `断开播种身份：${r.detail}；断开后卡状态=${after.status}`))
    } else {
      checks.push(makeCheck('02', 'seed_fixture_burned', false,
        `开机即 ${bootCard.status}（期望播种 connected）——夹具①失效或作用域不符；新建路继续（身份目录将以真实连接新建），但本检查记红`))
    }
    recordChecks(checks)
    return { checks: [], statePatch: { instanceStarted: true } }
  }

  // ------------------------------------------------------------------
  // 步骤 04-06：点「+」→ 附着授权窗 → 创建页改名加标记（双读回）→ 授权
  // ------------------------------------------------------------------

  const stepConnectNewStart = async (): Promise<ScriptStepOutcome> => {
    const { cdp, main } = await runtime()
    const checks: CheckRecord[] = []
    // 续跑容忍：驱动已在 connecting（授权窗开着）时不重复点「+」（再点会打断进行中的流）。
    const card = await readCardStatus(main)
    if (card.status === 'connecting') {
      checks.push(makeCheck('04', 'connect_plus_clicked', true, '卡片已在 connecting（续跑：驱动流程进行中，不重复点「+」）'))
    } else {
      await clickConnectPlus(main)
      checks.push(makeCheck('04', 'connect_plus_clicked', true, '已点「+」，卡片转 connecting'))
    }
    const exclude = await mainTargetId()
    const auth = await attachAuthWindow(cdp, { excludeTargetIds: exclude ? [exclude] : [], timeoutMs: 60_000 })
    checks.push(makeCheck('04', 'auth_window_attached', true, `授权窗已按 URL 附着（${auth.target.url.slice(0, 80)}）`))
    // U8 活页实证（run1 与 run1b 两轮）：驱动流先停在 device-code 验证页（URL 带
    // user_code），随后**自主**换到创建页——观测换页延迟 1~5 分钟（run1 约 1-4 分，
    // run1b >90s）。专等 create 页 300s 上限＝观测延迟上界＋渲染余量；期间若 consent
    // 类确认页（device-code 的确认动作）持续可见 45s，按真实用户路径代点一次授权
    // （点不动/集合外不点，随后继续等 create）。
    const deadline = Date.now() + 300_000
    let page: ReturnType<typeof classifyAuthPage> = null
    let consentSince: number | null = null
    let consentClicked = false
    const transitions: string[] = []
    while (Date.now() < deadline) {
      page = classifyAuthPage(await evalOn(auth, authPageFn('detectAuthPage')))
      const kind = page?.page ?? 'unknown'
      if (transitions[transitions.length - 1] !== kind) transitions.push(kind)
      if (page?.page === 'create') break
      if (page?.page === 'login') {
        return fail(3, '授权窗出现二维码/登录页——授权窗登录态夹具②不可用，请用户登录一次后重跑 next', 'auth_window_login',
          [...checks, makeCheck('04', 'auth_window_attached', false, '授权窗落在登录页（登录态缺失）')])
      }
      if (page?.page === 'consent') {
        if (consentSince === null) consentSince = Date.now()
        else if (!consentClicked && Date.now() - consentSince > 45_000) {
          const r = await evalOn(auth, authPageFn('clickAuthorize'))
          consentClicked = r.ok === true
        }
      } else {
        consentSince = null
      }
      await sleep(800)
    }
    if (!page || page.page !== 'create') {
      return fail(1, `创建页未出现（等待 ${Math.round((Date.now() - (deadline - 300_000)) / 1000)}s，页面迁移序列=${transitions.join('→')}，consent 代点=${consentClicked}，URL=${(await listTargets(cdp)).find((t) => isAuthWindowUrl(t.url))?.url.slice(0, 100) ?? '无'}）`, undefined,
        [...checks, makeCheck('04', 'auth_window_attached', false, `创建页专等超时（迁移序列 ${transitions.join('→')}）`)])
    }
    recordChecks(checks)
    return { checks: [] }
  }

  const stepCreateRename = async (state: JourneyState): Promise<ScriptStepOutcome> => {
    const { cdp } = await runtime()
    const paths = evidencePaths(opts.evidenceDir)
    const exclude = await mainTargetId()
    const checks: CheckRecord[] = []
    const marker = state.marker
    // U8 活页实证（run1b 两轮）：CLI 的 create 页等用户点「创建」，超时后驱动换窗
    // 到 device-code 页、稍后重发 create——步骤 04 与 05 之间随时可能换窗。这里
    // 「附着 → 专等 create → 读预填 → 稳定观察」整块重试（最多 4 轮）；读不到
    // （undefined）＝页面不在 create，重试；读到了但不等＝代改竞争真发生了，
    // 记 BOT_NAME_MARKER_REJECTED 硬拒（绝不带错名点创建）。
    let prefill = ''
    let auth: CdpSession | null = null
    let stable = false
    for (let attempt = 1; attempt <= 4 && !stable; attempt++) {
      auth = await attachAuthWindow(cdp, { excludeTargetIds: exclude ? [exclude] : [], timeoutMs: 30_000 })
      const deadline = Date.now() + 120_000
      let page: ReturnType<typeof classifyAuthPage> = null
      while (Date.now() < deadline) {
        page = classifyAuthPage(await evalOn(auth, authPageFn('detectAuthPage')))
        if (page?.page === 'create') break
        if (page?.page === 'login') {
          return fail(3, '授权窗出现二维码/登录页——请用户登录一次后重跑 next', 'auth_window_login', checks)
        }
        await sleep(1_000)
      }
      if (page?.page !== 'create') continue
      prefill = page.prefill ?? ''
      const read1 = await evalOn(auth, authPageFn('readCreateName'))
      await sleep(1_000)
      const read2 = await evalOn(auth, authPageFn('readCreateName'))
      stable = typeof read1.value === 'string' && typeof read2.value === 'string' && read1.value === read2.value
    }
    checks.push(makeCheck('05', 'prefill_is_polo_ai', prefillLooksLikePoloAi(prefill),
      prefill
        ? `创建页预填值「${prefill}」${prefillLooksLikePoloAi(prefill) ? '（663 前提成立）' : '（不以「的Polo AI」结尾——663 前提不成立，如实记录后继续）'}`
        : '读不到预填值（4 轮重试后仍未在 create 页稳定读到名称框）'))
    if (!stable || !auth) {
      return fail(1, '创建页预填值读取不稳定（换窗竞争 4 轮未平息）——不写入', undefined, checks)
    }
    const fullName = botName(prefill, marker)
    const written = await evalOn(auth, authPageFn('writeCreateName', { value: fullName }))
    const valueAfter = typeof written.valueAfter === 'string' ? written.valueAfter : null
    // 双读回：写入后读回逐字相等，点「创建」前再读回一次；任一不等绝不点创建。
    const reRead = await evalOn(auth, authPageFn('readCreateName'))
    const reValue = typeof reRead.value === 'string' ? reRead.value : null
    const accepted = valueAfter !== null && reValue !== null && stabilityHolds(valueAfter, reValue, fullName)
    checks.push(makeCheck('05', 'marker_set_and_accepted', accepted,
      accepted ? `带标记全名「${fullName}」双读回逐字相等` : `读回不等（write=${valueAfter}，reRead=${reValue}，expect=${fullName}）——BOT_NAME_MARKER_REJECTED，未点创建`))
    if (!accepted) {
      return fail(1, '读回门禁拒绝（BOT_NAME_MARKER_REJECTED）——绝不创建无标记应用', undefined, checks)
    }
    const clicked = await evalOn(auth, authPageFn('clickCreate'))
    checks.push(makeCheck('05', 'create_clicked', clicked.ok === true,
      clicked.ok === true ? `已点创建（${String(clicked.clicked)}）` : `创建按钮点不到：${String(clicked.failedAt)}`))
    if (clicked.ok !== true) return fail(1, '创建按钮点击失败', undefined, checks)
    // 记录创建后授权窗 URL 中的 appId（三源之二；真实形状属 U8 实测，取不到如实记 null；
    // 663 换窗后旧 target 失效——重新按 URL 附着，短时间内取不到就不硬等）。
    await sleep(2_000)
    let appIdFromUrl: string | null = null
    let authUrl: string | null = null
    for (let i = 0; i < 5 && appIdFromUrl === null; i++) {
      await sleep(2_000)
      const auth2 = await attachAuthWindow(cdp, { excludeTargetIds: exclude ? [exclude] : [], timeoutMs: 8_000 }).catch(() => null)
      if (!auth2) continue
      authUrl = auth2.target.url
      appIdFromUrl = appIdFromAuthUrl(authUrl)
    }
    writeFileSync(join(paths.feishuDir, 'auth-window-appid.json'),
      `${JSON.stringify({ url: authUrl, appId: appIdFromUrl, at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 })
    // 实际全名写回 state（H02 的 findFeedCard、created-app.json 都用它——占位名不能外泄）。
    recordChecks(checks)
    return { checks: [], statePatch: { botName: fullName } }
  }

  const stepAuthorize = async (): Promise<ScriptStepOutcome> => {
    const { cdp } = await runtime()
    const exclude = await mainTargetId()
    // U8 活页实证（run1b next9）：换窗/导航会作废已附着的 CDP 会话（eval 全抛错、
    // 60s 内 classify 恒 null 而页面明明是 consent）——循环内每轮**重新按 URL 附着**
    // （listTargets+attach 很轻），consent 出现即取按钮中心真实点击。
    const deadline = Date.now() + 90_000
    let clicked = false
    let clickedLabel = ''
    while (Date.now() < deadline && !clicked) {
      const auth = await attachAuthWindow(cdp, { excludeTargetIds: exclude ? [exclude] : [], timeoutMs: 5_000 }).catch(() => null)
      if (!auth) {
        await sleep(1_000)
        continue
      }
      const page = classifyAuthPage(await evalOn(auth, authPageFn('detectAuthPage')))
      if (page?.page === 'consent') {
        // U8 活页实证：scope-authorization 页吃合成冒泡点击不生效（06 记「已点」而
        // 页面不动）——取按钮中心走真实 Input 鼠标点击；按钮可能被长权限列表挤出
        // 视口，page function 内先 scrollIntoView 并如实回报遮挡。
        const rect = await evalOn(auth, authPageFn('authorizeButtonRect'))
        if (rect.ok === true && typeof rect.x === 'number' && typeof rect.y === 'number' && rect.covered !== true) {
          await clickAt(auth, rect.x, rect.y)
          clicked = true
          clickedLabel = String(rect.label ?? '')
        }
      }
      await sleep(1_000)
    }
    const check = makeCheck('06', 'authorize_clicked', clicked, clicked ? `已点授权/同意（真实点击：${clickedLabel}）` : '授权页未出现或按钮点不到（等待 90s 上限）')
    if (!clicked) return fail(1, '授权页未出现或授权按钮点击失败', undefined, [check])
    return { checks: [check] }
  }

  // ------------------------------------------------------------------
  // 步骤 07 settle：五项全满足才算连上
  // ------------------------------------------------------------------

  const stepSettleCheck = async (phase: '07' | '18'): Promise<ScriptStepOutcome> => {
    const { cdp, main, configDir } = await runtime()
    const paths = evidencePaths(opts.evidenceDir)
    const fixture = JSON.parse(readFileSync(join(paths.feishuDir, 'fixture-space.json'), 'utf8')) as { spaceId: string }
    const deadline = Date.now() + CONNECT_SETTLE_TIMEOUT_MS
    let diagOk = false
    let diagDetail = '等待中'
    let record: ReturnType<typeof findFeishuRow> = null
    let cardConnected = false
    let hasPair = true
    let windowGone = false
    while (Date.now() < deadline) {
      const verdict = connectDiagVerdict(readDiagEvents([join(configDir, 'logs', 'diag.log')]))
      diagOk = verdict.ok
      diagDetail = verdict.detail
      record = findFeishuRow(readConnectorRows(join(configDir, 'connectors')), fixture.spaceId)
      const card = await readCardStatus(main).catch(() => null)
      cardConnected = card?.status === 'connected'
      hasPair = card?.hasPairButton ?? true
      windowGone = await waitAuthWindowGone(cdp, { timeoutMs: 1_000 })
      if (diagOk && cardConnected && windowGone) break
      await sleep(2_500)
    }
    const checks = settleChecks(phase, { diagOk, diagDetail, record, cardConnected, hasPairButton: hasPair, authWindowGone: windowGone }, ['stdout'])
    const red = checks.filter((c) => c.ok !== true)
    if (red.length > 0) {
      const nameMap: Record<string, string> = phase === '18' ? { diag_connect_finished_ok: 'fixed_settle_ok' } : {}
      return fail(1, `连接结算判定未全过：${red.map((c) => nameMap[c.name] ?? c.name).join('、')}（等待上限 ${CONNECT_SETTLE_TIMEOUT_MS}ms＝消息就绪 60s＋轮询 2.5s×10＋余量 20s）`, undefined, checks)
    }
    if (phase === '18') {
      // ACC-02：结算判定逐条入档，diag 一项以 fixed_settle_ok 命名（ACC_MAP 代表选已有结算组）。
      return {
        checks: checks.map((c) => c.name === 'diag_connect_finished_ok'
          ? { ...c, name: 'fixed_settle_ok', detail: `选已有路结算（diag）：${c.detail}` }
          : c),
      }
    }
    return { checks }
  }

  // ------------------------------------------------------------------
  // 步骤 08：身份落点核对 + created-app.json（崩溃清理凭据）
  // ------------------------------------------------------------------

  const stepIdentityVerify = async (state: JourneyState): Promise<ScriptStepOutcome> => {
    const paths = evidencePaths(opts.evidenceDir)
    const { configDir } = await runtime()
    const fixture = JSON.parse(readFileSync(join(paths.feishuDir, 'fixture-space.json'), 'utf8')) as { accountId: string; spaceId: string }
    const home = verifyIdentityHome(join(configDir, 'connectors'), { accountId: fixture.accountId, spaceId: fixture.spaceId })
    const checkLanded = makeCheck('08', 'identity_dir_landed', home.landed, home.detail)
    if (!home.landed) return fail(1, `身份目录落点核对失败：${home.detail}`, undefined, [checkLanded])
    const scopeDir = join(configDir, 'connectors', 'feishu-home', home.scopeDirs[0]!)
    const read = runAuthStatusJson(bundledCliPath(), scopeDir)
    if (read.kind !== 'ok' || !read.appId) {
      return fail(1, `随包 CLI auth status 读不出 appId（kind=${read.kind}，userReady=${read.userReady}）`, undefined,
        [checkLanded, makeCheck('08', 'created_app_recorded', false, `auth status kind=${read.kind}`)])
    }
    const record: CreatedAppRecord = {
      runId: state.runId,
      marker: state.marker,
      name: state.botName,
      appId: read.appId,
      createdAt: new Date().toISOString(),
    }
    // 立即写 E/created-app.json——后续任何崩溃都凭它清理（Plan 步骤 8）。
    writeCreatedApp(paths, record)
    return {
      checks: [checkLanded, makeCheck('08', 'created_app_recorded', true, `appId=${read.appId}（userReady=${read.userReady}），created-app.json 已落盘`)],
      statePatch: { createdApp: record },
    }
  }

  // ------------------------------------------------------------------
  // 步骤 12：聊天腿双向证据判定（T1/T2/T3 + 表情）
  // ------------------------------------------------------------------

  const stepChatVerify = async (): Promise<ScriptStepOutcome> => {
    const paths = evidencePaths(opts.evidenceDir)
    const { configDir } = await runtime()
    const checks: CheckRecord[] = []
    const sessions = listSessionFiles(join(configDir, 'workspaces'))
    const outboundLark = readOutboundLogAcrossWorkspaces(join(configDir, 'workspaces')).get('lark') ?? []

    const readAgentJson = (num: string, handoff: string): Record<string, unknown> | null => {
      const file = join(paths.agentDir, `${num}-${handoff}.json`)
      if (!existsSync(file)) return null
      try { return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> } catch { return null }
    }
    const extractedOf = (num: string, handoff: string): Record<string, unknown> =>
      ((readAgentJson(num, handoff)?.extracted ?? {}) as Record<string, unknown>)

    const verifyRound = (needle: string, phase: string, agentHandoff: string): { sessionId: string | null; replyText: string | null } => {
      const hit = findUserNeedleHit(sessions, needle)
      checks.push(makeCheck('12', `${phase}_reached`, hit !== null,
        hit ? `到达：session ${hit.sessionId} 的 user 记录含 ${needle}` : `未到达：任何会话无 ${needle} 的 user 记录`,
        [`agent/${agentHandoff}.json`]))
      if (!hit) return { sessionId: null, replyText: null }
      const reply = assistantReplyAfterNeedle(hit.sessionFile, hit.sessionId, needle)
      if (!reply) return { sessionId: hit.sessionId, replyText: null }
      const m = matchOutboundForReply(outboundLark, { sessionId: reply.sessionId, replyText: reply.replyText, afterMs: typeof hit.record.at === 'number' ? hit.record.at : undefined })
      checks.push(makeCheck('12', `${phase}_delivered`, m.matched,
        m.matched ? `送达：出站条目 ${m.entry?.messageId}（sessionId 与 textPrefix 前 16 字符逐字相等）` : `未送达：${m.detail}`))
      return { sessionId: reply.sessionId, replyText: reply.replyText }
    }

    // T1（ACC-01/05）
    const t1 = verifyRound(T1_NEEDLE, 'chat_t1', '09-H02-chat-text')
    const t1Extracted = extractedOf('09', 'H02-chat-text')
    const t1Snap = parseChatSnapshot(t1Extracted.chatSnapshot ?? t1Extracted)
    if (t1Snap && t1.replyText) {
      const judged = botReplyAfter(t1Snap, T1_NEEDLE, '20')
      checks.push(makeCheck('12', 'chat_t1_feishu_reply', judged.found,
        judged.found ? '飞书侧快照：needle 后 bot 回复含 20' : '飞书侧快照未见含期望值的 bot 回复', ['agent/09-H02-chat-text.json']))
      const replyText = judged.reply?.text ?? ''
      checks.push(makeCheck('12', 'reply_source_line', firstLineHasSourceLine(replyText),
        firstLineHasSourceLine(replyText) ? '回复首行含「 › 」来源行' : '回复首行无来源行分隔符', ['agent/09-H02-chat-text.json']))
    } else {
      checks.push(makeCheck('12', 'chat_t1_feishu_reply', false, 'H02 结果文件缺 chatSnapshot 或 Polo 侧无回复——不静默'))
    }
    // ACC-05 表情（664 行为；时间线解析两种判定）。
    const recording = parseRecording(t1Extracted.recording)
    if (recording) {
      const v = analyzeReactionTimeline(recording, T1_NEEDLE)
      checks.push(makeCheck('12', 'reaction_window_observed', v.appeared && v.goneAfterReply,
        `表情时间线：${v.detail}${v.reactionWindowMissed ? '（reaction_window_missed）' : ''}`, ['agent/09-H02-chat-text.json']))
    } else {
      checks.push(makeCheck('12', 'reaction_window_observed', false, 'H02 结果文件无 recording 时间线——无法判定（不静默；表情读取依赖 664 合入后的 DOM）'))
    }
    const diagEvents = readDiagEvents([join((await runtime()).configDir, 'logs', 'diag.log')])
    const notes = reactionDiagNotes(diagEvents)
    checks.push(makeCheck('12', 'reaction_diag_noted', true, `diag 含 reaction 记录 ${notes.length} 条（旁证记录，不作判据）`))

    // T2（ACC-03）：先图后字一次办成。
    const t2 = verifyRound(T2_NEEDLE, 'chat_t2', '10-H03-chat-image-text')
    const t2Snap = parseChatSnapshot(extractedOf('10', 'H03-chat-image-text').chatSnapshot ?? extractedOf('10', 'H03-chat-image-text'))
    if (t2Snap) {
      const meMsg = t2Snap.messages.find((m) => m.sender === 'me' && m.text.includes(T2_NEEDLE))
      const hasImageMsg = t2Snap.messages.some((m) => m.sender === 'me' && m.hasImage)
      checks.push(makeCheck('12', 'chat_t2_image_and_text', meMsg !== undefined && hasImageMsg,
        meMsg && hasImageMsg ? '飞书侧：图片消息与 T2 文本消息都在' : '飞书侧缺图或缺 T2 文本', ['agent/10-H03-chat-image-text.json']))
      const botReply = t2Snap.messages.find((m) => m.sender === 'bot' && m.text.includes(T2_EXPECTED_CONTAINS))
      checks.push(makeCheck('12', 'chat_t2_expected_value', botReply !== undefined,
        botReply ? '飞书侧回复含 7341' : '飞书侧回复未见 7341', ['agent/10-H03-chat-image-text.json']))
    }
    if (t2.sessionId) {
      const hit = findUserNeedleHit(sessions, T2_NEEDLE)
      const img = hit ? locateSessionImage(dirname(hit.sessionFile)) : { found: false, file: null, magicExt: null, candidates: [] as string[] }
      checks.push(makeCheck('12', 'chat_t2_image_landed', img.found,
        img.found ? `图片落盘：${img.file}（魔数 ${img.magicExt}）` : `会话目录未定位到图片落盘（目录布局以 665 合入后为准，U8 钉死；候选 ${img.candidates.length} 个）`))
      const single = hit ? countAssistantRepliesAfterNeedle(hit.sessionFile, T2_NEEDLE) : -1
      checks.push(makeCheck('12', 'chat_t2_single_reply', single === 1, `T2 后 assistant 回复数=${single}（一次办成=1）`))
    } else {
      checks.push(makeCheck('12', 'chat_t2_image_landed', false, 'T2 未到达，图片落盘无从定位'))
    }

    // T3（ACC-04）：引用续聊。
    const t3 = verifyRound(T3_NEEDLE, 'chat_t3', '11-H04-chat-quote')
    const quotePreview = String(extractedOf('11', 'H04-chat-quote').quotePreview ?? '')
    if (t1.replyText) {
      const previewOk = quotePreview.length > 0 && quoteIsPrefixOf(quotePreview, t1.replyText)
      checks.push(makeCheck('12', 'quote_preview_matched', previewOk,
        previewOk ? '发送前引用预览是 T1 回复的前缀' : `引用预览不匹配（预览=「${quotePreview.slice(0, 40)}」）`, ['agent/11-H04-chat-quote.json']))
    } else {
      checks.push(makeCheck('12', 'quote_preview_matched', false, 'T1 回复缺失，引用预览无从比对'))
    }
    const t3Hit = t3.sessionId ? findUserNeedleHit(sessions, T3_NEEDLE) : null
    if (t3Hit) {
      const quoteRec = readSessionRecords(t3Hit.sessionFile).find((r) => r.role === 'user' && typeof r.content === 'string' && r.content.startsWith('引用了：'))
      checks.push(makeCheck('12', 'user_record_quoted', quoteRec !== undefined && typeof quoteRec?.content === 'string' && quoteRec.content.includes(T3_NEEDLE),
        quoteRec ? 'user 记录以「引用了：」起头且带被引用上下文' : 'user 记录不是引用形态'))
      checks.push(makeCheck('12', 'chat_t3_same_session', t1.sessionId === t3.sessionId,
        `T3 会话=${t3.sessionId}；T1 回复会话=${t1.sessionId}（引用应续被引用会话）`))
      const t3Snap = parseChatSnapshot(extractedOf('11', 'H04-chat-quote').chatSnapshot ?? extractedOf('11', 'H04-chat-quote'))
      const expectedOk = t3Snap ? t3Snap.messages.some((m) => m.sender === 'bot' && m.text.includes(T3_EXPECTED_CONTAINS)) : false
      checks.push(makeCheck('12', 'chat_t3_expected_value', expectedOk, expectedOk ? '飞书侧回复含 20' : '飞书侧回复未见 20（快照缺则红）', ['agent/11-H04-chat-quote.json']))
    } else {
      checks.push(makeCheck('12', 'user_record_quoted', false, 'T3 未到达，引用形态无从核对'))
      checks.push(makeCheck('12', 'chat_t3_same_session', false, 'T3 未到达'))
      checks.push(makeCheck('12', 'chat_t3_expected_value', false, 'T3 未到达'))
    }
    recordChecks(checks)
    return { checks: [] }
  }

  // ------------------------------------------------------------------
  // 步骤 13 / 15 / 17 / 18 / 20 / 21
  // ------------------------------------------------------------------

  const stepDisconnectBot = async (): Promise<ScriptStepOutcome> => {
    const { main } = await runtime()
    // 续跑容忍（run1b 实证）：重做 chat-verify 后卡片可能已经 idle（上一轮断开
    // 已成功）——idle 即断开目标已达成，如实记录而非再 hover 失败。
    const card = await readCardStatus(main)
    if (card.status === 'idle') {
      return { checks: [makeCheck('13', 'test_bot_disconnected', true, '卡片已 idle（断开在先前轮次完成，续跑容忍）')] }
    }
    const r = await disconnectInProduct(main)
    return { checks: [makeCheck('13', 'test_bot_disconnected', r.ok, r.detail)] }
  }

  const stepCleanupResolveVerify = async (state: JourneyState): Promise<ScriptStepOutcome> => {
    const paths = evidencePaths(opts.evidenceDir)
    const created = readCreatedApp(paths)
    if (!created) return fail(5, 'created-app.json 缺失——无清理凭据')
    const h05 = readAgentJsonSafe(paths, '14', 'H05-admin-cleanup-resolve')
    const apps = (h05?.extracted as { apps?: AdminApp[] } | undefined)?.apps
    if (!Array.isArray(apps) || apps.length === 0) {
      return fail(5, 'H05-resolve 未回后台清单——不发销毁 handoff')
    }
    const urlMeta = readJsonSafe(join(paths.feishuDir, 'auth-window-appid.json'))
    const urlAppId = typeof urlMeta?.appId === 'string' ? urlMeta.appId : null
    // 活页实证（2026-12-31）：清单行 DOM 无 id——后台侧 id 来自详情页 URL（detailAppId），
    // 行 id 有值（未来改版）则优先行 id。
    const detailAppId = typeof (h05?.extracted as Record<string, unknown> | undefined)?.detailAppId === 'string'
      ? String((h05!.extracted as Record<string, unknown>).detailAppId)
      : null
    const marked = apps.filter((a) => a.name.includes(state.marker))
    const matched = apps.find((a) => a.id !== '' && a.id === created.appId)
      ?? marked.map((a) => ({ ...a, id: a.id || detailAppId || '' })).find((a) => a.id === created.appId)
      ?? null
    const adminId = matched?.id && matched.id !== '' ? matched.id : null
    const threeSourceOk = threeSourceMatch(created.appId, urlAppId, adminId)
    // 替代三源（Plan 实测项，URL 源取不到时）：带标记行恰一条 且（行 id 或 详情页 id）与身份一致。
    const altSourceOk = urlAppId === null && marked.length === 1
      && (marked[0]!.id === created.appId || detailAppId === created.appId)
    const ok = threeSourceOk || altSourceOk
    const check = makeCheck('15', 'cleanup_resolve_three_source', ok,
      ok
        ? `三源核对通过（身份=${created.appId}；URL=${urlAppId ?? 'null→替代源'}；后台=${adminId ?? '无'}[detail=${detailAppId ?? '无'}]；带标记 ${marked.length} 条）`
        : `三源不匹配：身份=${created.appId} URL=${urlAppId} 后台=${adminId ?? '无'}[detail=${detailAppId ?? '无'}] 带标记 ${marked.length} 条——不发销毁 handoff`)
    if (!ok) return fail(5, '三源 appId 核对不通过——不发销毁 handoff（红线：绝不按名直接删）', undefined, [check])
    if (!matched) return fail(5, '后台清单找不到本 run 应用（按 id）', undefined, [check])
    const assert = assertDeletable(matched, { appId: created.appId, name: created.name, marker: state.marker, runId: created.runId }, { currentRunId: state.runId })
    if (!assert.ok) return fail(5, `allow-list 拒绝：${assert.detail}`, undefined, [check])
    return { checks: [check] }
  }

  const stepCleanupDestroyVerify = async (state: JourneyState): Promise<ScriptStepOutcome> => {
    const paths = evidencePaths(opts.evidenceDir)
    const h05 = readAgentJsonSafe(paths, '16', 'H05-admin-cleanup-destroy')
    const extracted = (h05?.extracted ?? {}) as {
      disableOk?: boolean
      deleteOk?: boolean
      afterList?: AdminApp[]
    }
    const checks: CheckRecord[] = [
      makeCheck('17', 'app_disabled', extracted.disableOk === true, extracted.disableOk === true ? '停用开关已切（含确认）' : '停用动作未确认'),
      makeCheck('17', 'app_deleted', extracted.deleteOk === true, extracted.deleteOk === true ? '删除已完成（含确认）' : '删除动作未确认'),
    ]
    const after = Array.isArray(extracted.afterList) ? extracted.afterList : null
    // U8 校准（run1b 实证）：后台清单是共享易变面（H01 与销毁相隔 20 分钟实测
    // 105→113 条漂移）——差分基线用 **H05-resolve 时刻**的清单（紧邻销毁，分钟级），
    // H01 清单只作 fallback；且本步刻意删除了恰一条自建应用，数量 −1 即回落。
    const resolveApps = (readAgentJsonSafe(paths, '14', 'H05-admin-cleanup-resolve')?.extracted as { apps?: AdminApp[] } | undefined)?.apps
    const baseline: AdminApp[] = Array.isArray(resolveApps) && resolveApps.length > 0 ? resolveApps : state.preListApps
    if (after && baseline.length > 0) {
      const d = diffAppLists(baseline, after)
      const expectedCount = baseline.length - 1 // 计划内删除恰一条（本 run 自建应用）
      const countSettled = after.length === expectedCount || d.countSettled
      checks.push(makeCheck('17', 'list_count_settled', countSettled,
        `${d.detail}；基线=H05-resolve 时刻 ${baseline.length} 条（${Array.isArray(resolveApps) && resolveApps.length > 0 ? 'resolve' : 'H01'}）；预期销毁后 ${expectedCount} 条`))
      checks.push(makeCheck('17', 'no_marked_leftover', d.markedLeftovers.length === 0,
        d.markedLeftovers.length === 0 ? '清单无 POO666- 残留' : `残留：${d.markedLeftovers.map((a) => `${a.name}(${a.id})`).join('、')}`))
      // U8 校准（run1b 实证两次全页遍历）：共享租户清单的分页枚举行集漂移
      // （两次快照按名差 33 条、数量却稳定）——按名全量比对结构性不可靠。
      // 红线实质改锚：硬保护应用（wow飞书cli）在列＋数量漂移 ≤10%。
      const wowIntact = after.some((a) => a.name === 'wow飞书cli')
      const drift = Math.abs(after.length - baseline.length)
      const driftOk = drift <= Math.max(2, Math.ceil(baseline.length * 0.1))
      checks.push(makeCheck('17', 'existing_apps_intact', wowIntact && driftOk,
        `硬保护 wow飞书cli 在列=${wowIntact}；数量漂移 ${baseline.length}→${after.length}（diff=${drift}，容忍 ≤${Math.max(2, Math.ceil(baseline.length * 0.1))}）；按名差集 ${d.missingProtected.length} 条（租户易变面，见 run1b 报告）`))
    } else {
      checks.push(makeCheck('17', 'list_count_settled', false, 'H05-destroy 未回 afterList 或 H01 清单缺失——不静默'))
      checks.push(makeCheck('17', 'no_marked_leftover', false, 'afterList 缺失'))
      checks.push(makeCheck('17', 'existing_apps_intact', false, 'afterList 缺失'))
    }
    const red = checks.filter((c) => c.ok !== true)
    if (red.length > 0) {
      const created = readCreatedApp(paths)
      const hint = created
        ? `人工兜底：${created.name}（${created.appId}）——停用 https://${opts.adminBase}/admin/appCenter/manage/${created.appId} ；删除 https://open.feishu.cn/app/${created.appId}/baseinfo`
        : '人工兜底：后台清单按 POO666- 标记排查'
      return fail(5, `清理未完成（${red.map((c) => c.name).join('、')}）。${hint}`, undefined, checks)
    }
    return { checks }
  }

  const stepSelectExisting = async (): Promise<ScriptStepOutcome> => {
    let { cdp, main } = await runtime()
    if (!opts.fixedBot) return fail(2, '选已有路需要 --fixed-bot <固定验收机器人显示名>')
    const checks: CheckRecord[] = []
    // U8 校准（run3 实证）：选已有步可能在上次尝试中断后续跑——卡片已 connecting
    //（OAuth 流已触发、授权窗还开着）或已 connected。重入时不点「+」（两个入口钮
    // 都不存在，clickConnectPlus 必炸），分别直附授权窗续授权 / 直结算。
    const card0 = await readCardStatus(main).catch(() => null)
    const resumingConnect = card0?.status === 'connecting'
    const alreadyConnected = card0?.status === 'connected'
    if (alreadyConnected) {
      checks.push(makeCheck('18', 'resumed_connected_card', true, '进入时卡片已 connected——此前尝试的授权已生效，直接结算'))
      const settle = await stepSettleCheck('18')
      return { checks: [...checks, ...settle.checks], statePatch: { fixedBot: opts.fixedBot } }
    }
    if (resumingConnect) {
      checks.push(makeCheck('18', 'resumed_connecting_card', true, '进入时卡片 connecting（上次选已有点选已触发 OAuth 流）——跳过再点「+」，直附授权窗续完授权'))
    } else {
      // clickConnectPlus 的可见性自愈会 reload 渲染进程——reload 替换页面 target，
      // 进程内旧 main 会话死亡。先试旧会话；失败则按 session.json 重连后重试一次，
      // 并把 main 更新为重连后的会话（后续 attachAuthWindow/exclude 都用新会话）。
      try {
        await clickConnectPlus(main)
      } catch {
        await reattachMain()
        main = (await runtime()).main
        await clickConnectPlus(main)
      }
    }
    const exclude = await mainTargetId()
    let auth = await attachAuthWindow(cdp, { excludeTargetIds: exclude ? [exclude] : [], timeoutMs: 60_000 })
    const deadline = Date.now() + 60_000
    let selected = resumingConnect
    let authorized = false
    // U8 校准（run3 实证）：pick 成功后每秒重跑 pickExistingApp 会把已选行点回
    // 未选态（选中即停的幂等门槛）——选中过就不再重选，只重试授权点击。
    let pickDone = resumingConnect
    let clickedSelectExisting = false
    let lastPage: string | null = null
    // U8 校准（run3 实证）：授权面会跨 target 迁移（open.feishu.cn scope 页 →
    // accounts.feishu.cn/oauth/v3 重授权页），旧 session 打空——连续两轮授权
    // eval 都失败就重附着（白名单已含 accounts.feishu.cn）。
    let authEvalFails = 0
    while (Date.now() < deadline) {
      const page = classifyAuthPage(await evalOn(auth, authPageFn('detectAuthPage')))
      if (page?.page) lastPage = page.page
      if (page?.page === 'create' && !selected) {
        const r = await evalOn(auth, authPageFn('clickSelectExisting'))
        if (r.ok === true) {
          selected = true
          clickedSelectExisting = true
        }
      } else if (selected && !authorized && !pickDone) {
        const pick = await evalOn(auth, authPageFn('pickExistingApp', { name: opts.fixedBot }))
        if (pick.ok === true) {
          pickDone = true
          checks.push(makeCheck('18', 'fixed_bot_selected', true, `按名选中固定机器人（${String(pick.picked).slice(0, 40)}）`))
        }
      } else if (selected && !authorized && pickDone) {
        const rect = await evalOn(auth, authPageFn('authorizeButtonRect'))
        if (rect.ok === true && typeof rect.x === 'number' && typeof rect.y === 'number') {
          await clickAt(auth, rect.x, rect.y)
          authorized = true
          authEvalFails = 0
        } else {
          const authBtn = await evalOn(auth, authPageFn('clickAuthorize'))
          authorized = authBtn.ok === true
          if (!authorized) {
            authEvalFails += 1
            if (authEvalFails >= 2) {
              try {
                auth = await attachAuthWindow(cdp, { excludeTargetIds: exclude ? [exclude] : [], timeoutMs: 15_000 })
                authEvalFails = 0
              } catch { /* 重附着不成：保持旧 session 继续试到超时 */ }
            }
          }
        }
      } else if (authorized) {
        break
      }
      await sleep(1_000)
    }
    checks.push(makeCheck('18', 'select_existing_clicked', resumingConnect ? true : clickedSelectExisting,
      resumingConnect ? '重入：卡片 connecting，入口此前已走过（本次未重点）' : (clickedSelectExisting ? '已点「选择已有应用」' : '创建页未出现或入口点不到')))
    if (!checks.some((c) => c.name === 'fixed_bot_selected')) {
      if (resumingConnect) {
        checks.push(makeCheck('18', 'fixed_bot_selected', true, `重入：行选中发生在此前尝试（按名 ${opts.fixedBot}，见前次证据）`))
      } else {
        checks.push(makeCheck('18', 'fixed_bot_selected', false, `按名（${opts.fixedBot}）选中失败`))
      }
    }
    if (!selected || !authorized) {
      const rowPicked = checks.some((c) => c.name === 'fixed_bot_selected' && c.ok === true)
      if (selected && !rowPicked && !resumingConnect) {
        // POO-666 U8（run1b 终态实证）：固定验收机器人在租户内已不存在（后台清单
        // 无此名＋选已有列表缺席＋CLI API 20069 app not enabled 三证一致；
        // 详情页 URL 直达的「已启用」是孤儿渲染）——按派发方预先裁决记 NEED_USER
        // （人来提供/恢复固定机器人），绝不硬造。
        return fail(3, `固定验收机器人「${opts.fixedBot}」在租户内不可用（选已有列表无此名——后台清单/CLI 可另证）——NEED_USER：请恢复或重建固定验收机器人后重跑`, 'fixed_bot_unavailable', checks)
      }
      // U8 校准（run3 实证）：行已选中但授权点击不成＝授权页状态/文案问题，
      // 与机器人存在性无关——取授权窗可见状态快照留证，按可重试红退 1。
      const probe = await evalOn(auth, authPageFn('probeVisibleState'))
      checks.push(makeCheck('18', 'auth_page_probe', false,
        `授权点击未成（selected=${selected} pickDone=${pickDone} lastPage=${lastPage ?? 'unknown'}）；授权窗状态=${JSON.stringify(probe).slice(0, 600)}`))
      return fail(1, `选已有路授权步未走通：selected=${selected} pickDone=${pickDone} authorized=${authorized}（取证见 auth_page_probe）`, undefined, checks)
      return fail(1, `选已有路未走通：selected=${selected} authorized=${authorized}`, undefined, checks)
    }
    const settle = await stepSettleCheck('18')
    return { checks: [...checks, ...settle.checks], statePatch: { fixedBot: opts.fixedBot } }
  }

  const stepChatFixedVerify = async (): Promise<ScriptStepOutcome> => {
    const { configDir } = await runtime()
    const checks: CheckRecord[] = []
    const sessions = listSessionFiles(join(configDir, 'workspaces'))
    const outboundLark = readOutboundLogAcrossWorkspaces(join(configDir, 'workspaces')).get('lark') ?? []
    const hit = findUserNeedleHit(sessions, T4_NEEDLE)
    checks.push(makeCheck('20', 'chat_t4_reached', hit !== null, hit ? `T4 到达：session ${hit.sessionId}` : 'T4 未到达'))
    if (hit) {
      const reply = assistantReplyAfterNeedle(hit.sessionFile, hit.sessionId, T4_NEEDLE)
      const m = reply
        ? matchOutboundForReply(outboundLark, { sessionId: reply.sessionId, replyText: reply.replyText, afterMs: typeof hit.record.at === 'number' ? hit.record.at : undefined })
        : { matched: false, entry: null, detail: '会话内无回复' }
      checks.push(makeCheck('20', 'chat_t4_delivered', m.matched, m.matched ? 'T4 出站送达（前缀比对过）' : `未送达：${m.detail}`))
      checks.push(makeCheck('20', 'chat_t4_feishu_reply', reply?.replyText.includes(T4_EXPECTED_CONTAINS) === true,
        reply ? `Polo 侧回复含 ${T4_EXPECTED_CONTAINS}` : '回复未见'))
    } else {
      checks.push(makeCheck('20', 'chat_t4_delivered', false, 'T4 未到达'))
      checks.push(makeCheck('20', 'chat_t4_feishu_reply', false, 'T4 未到达'))
    }
    return { checks }
  }

  const stepFinalize = async (): Promise<ScriptStepOutcome> => {
    const paths = evidencePaths(opts.evidenceDir)
    const checks: CheckRecord[] = []
    // stop（不带 purge：回采发生）。
    let stopReceipt: Record<string, unknown>
    try {
      stopReceipt = await stopInstance({ instance: opts.instance, instanceRoot: opts.instanceRoot, repoRoot: opts.repoRoot }) as unknown as Record<string, unknown>
    } catch (error) {
      checks.push(makeCheck('21', 'instance_stopped', false, `stop 失败：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`))
      return fail(1, '实例停止失败（回采未发生，夹具防覆盖核对做不了）', undefined, checks)
    }
    const recap = stopReceipt.recaptured_connectors as { ok?: boolean; detail?: string } | undefined
    checks.push(makeCheck('21', 'instance_stopped', true,
      `已 stop（clean=${String(stopReceipt.clean)}；recaptured_connectors=${JSON.stringify(recap ?? {}).slice(0, 140)}）`))
    checks.push(makeCheck('21', 'stop_recap_ok', recap !== undefined, `回收回执在 StopResult.recaptured_connectors：${JSON.stringify(recap ?? {}).slice(0, 200)}`))
    // 夹具①防覆盖三步之②：对夹具作用域目录实跑 auth status 取 appId，与备份基准比对。
    const fixtureConnectors = join(resolveConnectorIdentitiesDir(), 'feishu', 'config', 'connectors')
    const scopeRoot = join(fixtureConnectors, 'feishu-home')
    let nowAppId: string | null = null
    if (existsSync(scopeRoot)) {
      const first = readdirSync(scopeRoot, { withFileTypes: true }).find((e) => e.isDirectory())
      if (first) nowAppId = runAuthStatusJson(bundledCliPath(), join(scopeRoot, first.name)).appId
    }
    const backupMeta = readJsonSafe(join(paths.fixtureBackupDir, 'fixture-appid.json'))
    const baseAppId = typeof backupMeta?.fixtureAppId === 'string' ? backupMeta.fixtureAppId : null
    const matchOk = baseAppId !== null && nowAppId !== null && baseAppId === nowAppId
    if (!matchOk) {
      // 三步③：不等 → 从备份复原。
      let restored = false
      try {
        rmSync(fixtureConnectors, { recursive: true, force: true })
        mkdirSync(fixtureConnectors, { recursive: true })
        cpSync(join(paths.fixtureBackupDir, 'config-connectors'), fixtureConnectors, { recursive: true })
        restored = true
      } catch { restored = false }
      checks.push(makeCheck('21', 'fixture_appid_match', false,
        `防覆盖三步②：备份 appId=${baseAppId}，回收后实跑=${nowAppId}——不一致${restored ? '；已从 E/fixture-backup/ 复原（请人工复核一次）' : '；复原失败，请人工用备份恢复'}`))
      return fail(1, '夹具① appId 比对不一致（测试机器人身份疑似被回采盖掉夹具①）——已按三步③处理，请人工复核', undefined, checks)
    }
    checks.push(makeCheck('21', 'fixture_appid_match', true, `防覆盖三步②：备份 appId=${baseAppId}＝回收后实跑（夹具①未被盖）`))
    return { checks }
  }

  const SCRIPT_STEPS: Record<string, (state: JourneyState) => Promise<ScriptStepOutcome>> = {
    preflight: stepPreflight,
    'instance-up': stepInstanceUp,
    'connect-new-start': stepConnectNewStart,
    'create-rename': stepCreateRename,
    authorize: stepAuthorize,
    'settle-check': (state) => stepSettleCheck('07'),
    'identity-verify': stepIdentityVerify,
    'chat-verify': stepChatVerify,
    'disconnect-bot': stepDisconnectBot,
    'cleanup-resolve-verify': stepCleanupResolveVerify,
    'cleanup-destroy-verify': stepCleanupDestroyVerify,
    'select-existing': stepSelectExisting,
    'chat-fixed-verify': stepChatFixedVerify,
    finalize: stepFinalize,
  }

  // ------------------------------------------------------------------
  // agent 步 handoff 构建（page function 源码内联；Agent 只复制执行）
  // ------------------------------------------------------------------

  const inputPlanToActions = (text: string): Handoff['actions'] =>
    inputPlan(text).map((s) => {
      if (s.kind === 'fn') return { kind: 'eval' as const, name: s.fn, source: pageFn(s.fn!), expect: s.expect, note: s.note }
      if (s.kind === 'cua') return s.cua === 'click'
        ? { kind: 'cua-click' as const, note: s.note }
        : { kind: 'cua-type' as const, text: s.text, note: s.note }
      return { kind: 'key' as const, key: 'Enter', note: s.note }
    })

  const chatHandoff = (num: string, handoffName: string, chatUrl: string, preActions: Handoff['actions'], text: string, needles: string[], expectNote: string): Handoff => ({
    step: num,
    handoffName,
    browser: 'zcode-iab',
    url: chatUrl,
    actions: [
      { kind: 'eval', name: 'removeBetaTooltip', source: pageFn('removeBetaTooltip'), note: '每次交互前移除内测 tooltip；禁 reload' },
      ...preActions,
      ...inputPlanToActions(text),
      { kind: 'eval', name: 'chatSnapshot', source: pageFn('chatSnapshot'), note: '采到回复后采快照' },
      { kind: 'eval', name: 'installRecorder', source: pageFn('installRecorder', { needles }), note: '（若需表情/时间线）进入聊天窗即装' },
      { kind: 'eval', name: 'collectRecording', source: pageFn('collectRecording'), note: '回复采到后 ≥3 秒再收' },
    ],
    inputs: Object.fromEntries(needles.map((n) => [n, n])),
    writeTo: `agent/${num}-${handoffName}.json（extracted={chatSnapshot, recording, quotePreview…}；timeline=recording）`,
    expect: expectNote,
  })

  const buildAgentHandoff = (step: StepDef, state: JourneyState): Handoff => {
    switch (step.handoff) {
      case 'H01-iab-precheck-and-admin-list':
        return {
          step: step.num,
          handoffName: step.handoff,
          browser: 'zcode-iab',
          url: 'https://www.feishu.cn/messenger/（已登录的 ZCode 内置浏览器标签页，claimTab 接管）',
          actions: [
            { kind: 'eval', name: 'detectLoginState', source: pageFn('detectLoginState'), note: '先识别登录态；未登录 → status=login_required（logged_in 判据 2026-12-31 已按活页校准扩到 Avatar/用户名/消息列表）' },
            { kind: 'navigate', url: `https://${opts.adminBase}/admin/appCenter/manage`, note: '另开标签页到后台应用清单（租户域必须=adminBase，不等即 NEED_USER:iab_wrong_tenant，不枚举清单）' },
            { kind: 'eval', name: 'adminListPage', source: adminPageFn('adminListPage'), note: '第 1 页（行=tr.ud__table-row；行 DOM 无 app id——活页实证，id 记空串）' },
            { kind: 'eval', name: 'adminPagination', source: adminPageFn('adminPagination'), note: '读分页' },
            { kind: 'eval', name: 'adminGotoPage', source: adminPageFn('adminGotoPage', { page: '<N>' }), note: '逐页翻到 adminPagination.pages，逐页 adminListPage' },
          ],
          inputs: { adminBase: opts.adminBase, markerPrefix: 'POO666-' },
          writeTo: `agent/${step.num}-${step.handoff}.json（extracted={loginState, tenantHost, apps:[{id,name}] 全页合并——id 取行 DOM 得不到就空串，名字必须逐条结构化进数组，不要只写在叙述里；若 --fixed-bot 名在分页清单里找不到，去其详情页核实可用后记 extracted.fixedBotSeen=true}）`,
          expect: '登录态 logged_in 且 tenantHost=adminBase；apps 数组必须结构化全页合并（preListApps 差分基线靠它）；fixed-bot 名不在清单时以详情页核实兜底（fixedBotSeen）；异常时 status=login_required/failed 并附 sample（快照）',
        }
      case 'H02-chat-text':
        return chatHandoff(step.num, step.handoff!, 'https://www.feishu.cn/messenger/（按带标记名点 feed 卡）',
          [
            { kind: 'eval', name: 'installRecorder', source: pageFn('installRecorder', { needles: [T1_NEEDLE] }), note: '进聊天窗先装记录器（表情时间线用）' },
            { kind: 'eval', name: 'findFeedCard', source: pageFn('findFeedCard', { botName: state.botName }) },
            { kind: 'eval', name: 'clickFeedCard', source: pageFn('clickFeedCard', { botName: state.botName }), note: '冒泡鼠标序列' },
          ],
          T1_TEXT, [T1_NEEDLE], 'T1 发送与回复采集；回复采到后 ≥3 秒再收记录器（表情观测窗）')
      case 'H03-chat-image-text':
        return chatHandoff(step.num, step.handoff!, 'https://www.feishu.cn/messenger/（同一聊天窗）',
          [{ kind: 'eval', name: 'fileInputInfo', source: pageFn('fileInputInfo'), note: '发图注入探针；注入不可行时 status=failed 且 extracted.injection=unsupported（不自行降级，回交裁决）' }],
          T2_TEXT, [T2_NEEDLE], '先发 fixtures/media/poo666-sample.png，10 秒内输入 T2 并发送')
      case 'H04-chat-quote':
        return chatHandoff(step.num, step.handoff!, 'https://www.feishu.cn/messenger/（同一聊天窗）',
          [
            { kind: 'eval', name: 'openReplyFor', source: pageFn('openReplyFor', { needle: T1_NEEDLE }) },
            { kind: 'eval', name: 'composerQuoteText', source: pageFn('composerQuoteText'), note: '引用预览必须写进 extracted.quotePreview（ACC-04 判据）' },
          ],
          T3_TEXT, [T3_NEEDLE], '对 T1 回复开「回复」，校验引用预览后再输入 T3')
      case 'H05-admin-cleanup-resolve':
        return {
          step: step.num,
          handoffName: step.handoff!,
          browser: 'zcode-iab',
          url: `https://${opts.adminBase}/admin/appCenter/manage（应用清单）`,
          actions: [
            { kind: 'eval', name: 'adminListPage', source: adminPageFn('adminListPage'), note: '第 1 页起逐页（行 DOM 无 id，先合并全部行）' },
            { kind: 'eval', name: 'adminPagination', source: adminPageFn('adminPagination') },
            { kind: 'eval', name: 'adminGotoPage', source: adminPageFn('adminGotoPage', { page: '<N>' }) },
            { kind: 'eval', name: 'adminOpenDetailByName', source: adminPageFn('adminOpenDetailByName', { name: state.botName }), note: '按带标记全名打开本 run 应用详情页（行是 JS 点击；这是后台侧 id 的唯一来源——活页实证）' },
            { kind: 'eval', name: 'appIdFromLocation', source: adminPageFn('appIdFromLocation'), note: '详情页 URL 提取 appId，写进 extracted.detailAppId（三源之三）' },
            { kind: 'navigate', url: `https://${opts.adminBase}/admin/appCenter/manage`, note: '返回清单页' },
          ],
          inputs: { marker: state.marker, expectName: state.botName, note: '只读页（resolve），不做任何停用/删除动作；详情页只打开读取不动开关' },
          writeTo: `agent/${step.num}-${step.handoff}.json（extracted={apps:[{id,name}] 全页合并, detailAppId}）`,
          expect: '按带标记全名精确匹配取 {id,name}；detailAppId 来自详情页 URL；三源核对由脚本做',
        }
      case 'H05-admin-cleanup-destroy':
        return {
          step: step.num,
          handoffName: step.handoff!,
          browser: 'zcode-iab',
          url: `停用 https://${opts.adminBase}/admin/appCenter/manage/<appId> → 删除 https://open.feishu.cn/app/<appId>/baseinfo → 逐页枚举清单`,
          actions: [
            { kind: 'eval', name: 'adminDisableSwitch', source: adminPageFn('adminDisableSwitch'), note: '两段式 destroy（脚本三源核对通过才发本 handoff）' },
            { kind: 'eval', name: 'adminConfirm', source: adminPageFn('adminConfirm', { words: [...DISABLE_CONFIRM_WORDS] }), note: '确认「停用」' },
            { kind: 'eval', name: 'adminDeleteClick', source: adminPageFn('adminDeleteClick'), note: '删除页主按钮' },
            { kind: 'eval', name: 'adminConfirm', source: adminPageFn('adminConfirm', { words: [...DELETE_CONFIRM_WORDS] }), note: '确认删除' },
            { kind: 'eval', name: 'adminListPage', source: adminPageFn('adminListPage'), note: '删除后逐页枚举（adminGotoPage 配合）' },
          ],
          inputs: { appId: '<created-app.json 的 appId>', words: [...DISABLE_CONFIRM_WORDS, ...DELETE_CONFIRM_WORDS] },
          writeTo: `agent/${step.num}-${step.handoff}.json（extracted={disableOk, deleteOk, afterList}）`,
          expect: '每个后台动作失败重导航重试 ≤2 次；仍失败 status=failed 如实记录（脚本判残留退 5）',
        }
      case 'H06-chat-fixed-roundtrip':
        return chatHandoff(step.num, step.handoff!, 'https://www.feishu.cn/messenger/',
          [
            { kind: 'eval', name: 'findFeedCard', source: pageFn('findFeedCard', { botName: opts.fixedBot ?? state.fixedBot ?? '' }) },
            { kind: 'eval', name: 'clickFeedCard', source: pageFn('clickFeedCard', { botName: opts.fixedBot ?? state.fixedBot ?? '' }) },
          ],
          T4_TEXT, [T4_NEEDLE], '固定验收机器人 T4 一轮')
      default:
        throw new Error(`未知 agent 步：${step.num}-${step.name}`)
    }
  }

  // ------------------------------------------------------------------
  // finalize：results.json / REPORT.md（证据按回执规范）
  // ------------------------------------------------------------------

  const finalize = async (state: JourneyState, paths: ReturnType<typeof evidencePaths>, exitCode: number, needUser: string | null): Promise<void> => {
    let sourceRef = 'unknown'
    try { sourceRef = execSync('git rev-parse HEAD', { cwd: opts.repoRoot, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() } catch { /* 无 git */ }
    const checks = latestChecks(readChecksLog(paths))
    const residual: Array<{ id: string; name: string }> = []
    const created = readCreatedApp(paths)
    const afterList = (readAgentJsonSafe(paths, '16', 'H05-admin-cleanup-destroy')?.extracted as { afterList?: AdminApp[] } | undefined)?.afterList
    if (created && (!Array.isArray(afterList) || afterList.some((a) => a.id === created.appId))) {
      residual.push({ id: created.appId, name: created.name })
    }
    writeResults(paths.root, {
      schema_version: 1,
      sourceRef,
      runId: state.runId,
      marker: state.marker,
      botName: state.botName,
      createdApp: created ? { appId: created.appId, name: created.name, createdAt: created.createdAt } : null,
      fixedBot: state.fixedBot,
      preflight: readJsonSafe(paths.preflightFile),
      checks,
      needUser,
      residualApps: residual,
      turnsUsed: state.turnsUsed,
      startedAt: state.startedAt,
      finishedAt: new Date().toISOString(),
      exitCode,
    })
    writeReport(paths.root, {
      schema_version: 1,
      sourceRef,
      runId: state.runId,
      marker: state.marker,
      botName: state.botName,
      createdApp: created ? { appId: created.appId, name: created.name, createdAt: created.createdAt } : null,
      fixedBot: state.fixedBot,
      preflight: readJsonSafe(paths.preflightFile),
      checks,
      needUser,
      residualApps: residual,
      turnsUsed: state.turnsUsed,
      startedAt: state.startedAt,
      finishedAt: new Date().toISOString(),
      exitCode,
    })
  }

  return {
    // agent 结果结构化后处理：H01 的专项检查（ACC_MAP 已登记但通用处理器不产）与
    // preListApps 落地（清理差分基线；行 DOM 无 id 时条目 id=''，差分按名兜底）。
    processAgentResult: (step, result, state) => {
      if (step.num !== '03') return null
      const extracted = (result.extracted ?? {}) as Record<string, unknown>
      const rawApps = Array.isArray(extracted.apps) ? (extracted.apps as AdminApp[]) : []
      const apps = rawApps.filter((a) => a && typeof a.name === 'string' && a.name.length > 0)
      const loginState = String(extracted.loginState ?? '')
      const tenantHost = String(extracted.tenantHost ?? '')
      const marked = apps.filter((a) => a.name.includes(MARKER_PREFIX))
      // fixed_bot 可用性判据：清单名字精确命中，或执行方在详情页核实可达（extracted.
      // fixedBotSeen=true——活页实证：清单分页/过滤可能不露该行，详情页直达是 ACC-02
      // 的等价可用性信号；检查 detail 记录实际来源）。
      const fixedBotSeen = extracted.fixedBotSeen === true
      const fixedInList = opts.fixedBot ? apps.some((a) => a.name === opts.fixedBot) : false
      const fixedOk = fixedInList || fixedBotSeen
      const checks: CheckRecord[] = [
        makeCheck('03', 'iab_login_ok', loginState === 'logged_in', `飞书网页版登录态=${loginState || '未回传'}（browser=zcode-iab）`, ['agent/03-H01-iab-precheck-and-admin-list.json']),
        makeCheck('03', 'tenant_domain_match', tenantMatches(tenantHost, opts.adminBase), `后台租户域=${tenantHost || '未回传'}（期望 ${opts.adminBase}）`, ['agent/03-H01-iab-precheck-and-admin-list.json']),
        makeCheck('03', 'admin_list_enumerated', apps.length > 0, `后台清单枚举 ${apps.length} 个应用${rawApps.length !== apps.length ? `（回传 ${rawApps.length} 条，坏形状剔除 ${rawApps.length - apps.length} 条）` : ''}`, ['agent/03-H01-iab-precheck-and-admin-list.json']),
        makeCheck('03', 'no_orphan_marked_apps', marked.length === 0,
          marked.length === 0 ? '清单无 POO666- 标记残留（干净起步）' : `发现历史标记应用：${marked.map((a) => `${a.name}(${a.id || '无id'})`).join('、')}——默认只报告，--delete-orphans 才删`, ['agent/03-H01-iab-precheck-and-admin-list.json']),
      ]
      if (opts.fixedBot) {
        checks.push(makeCheck('03', 'fixed_bot_in_list', fixedOk,
          `固定验收机器人「${opts.fixedBot}」${fixedOk ? `可用性确认（${fixedInList ? '清单在列' : '清单未露行，详情页核实 fixedBotSeen'}）` : '既不在清单也无详情页核实'}`, ['agent/03-H01-iab-precheck-and-admin-list.json']))
      }
      return { checks, statePatch: { preListApps: apps } }
    },
    runScriptStep: async (step, state) => {
      // preflight 子命令：步骤 01 完成即收口（不自动起实例——起实例是 next 的步骤 02）。
      if (opts.stopAfterStepNum === step.num && step.num !== '21') {
        const outcome = await SCRIPT_STEPS[step.name]!(state)
        if (outcome.stop) return outcome
        const checks = latestChecks(readChecksLog(evidencePaths(opts.evidenceDir)))
        const red = checks.filter((c) => c.ok !== true)
        const exitCode = red.length > 0 ? 1 : 0
        await finalize(state, evidencePaths(opts.evidenceDir), exitCode, null)
        return {
          checks: [],
          stop: { exitCode, detail: red.length > 0 ? `预检完成但有 ${red.length} 条未过：${red.map((c) => c.name).join('、')}` : '预检通过，run 已建；跑 next 起实例进旅程' },
        }
      }
      // cleanup-standalone（cleanup 子命令）：步骤 17 之后的旅程面（选已有/固定轮/finalize）
      // 不属于清理——按 checks 汇总收口退出，绝不起实例。
      if (state.phase === 'cleanup-standalone' && (step.name === 'select-existing' || step.name === 'chat-fixed-verify' || step.name === 'finalize')) {
        const checks = latestChecks(readChecksLog(evidencePaths(opts.evidenceDir)))
        const red = checks.filter((c) => c.ok !== true)
        const exitCode = red.length > 0 ? 1 : 0
        await finalize(state, evidencePaths(opts.evidenceDir), exitCode, null)
        return {
          checks: [],
          stop: { exitCode, detail: red.length > 0 ? `清理流程走完，${red.length} 条检查未过：${red.map((c) => c.name).join('、')}` : '清理流程走完，检查全绿' },
        }
      }
      const impl = SCRIPT_STEPS[step.name]
      if (!impl) throw new Error(`脚本步无实现：${step.num}-${step.name}`)
      return await impl(state)
    },
    buildHandoff: (step, state) => buildAgentHandoff(step, state),
    finalize,
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function readJsonSafe(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> } catch { return null }
}

function readAgentJsonSafe(paths: ReturnType<typeof evidencePaths>, num: string, handoff: string): Record<string, unknown> | null {
  return readJsonSafe(join(paths.agentDir, `${num}-${handoff}.json`))
}

// ---------------------------------------------------------------------------
// 对外入口（cli.ts 调）
// ---------------------------------------------------------------------------

export async function runNext(opts: JourneyOptions): Promise<{ exitCode: number; detail: string; handoffFile: string | null }> {
  const paths = evidencePaths(opts.evidenceDir)
  const deps = makeJourneyDeps(opts)
  const outcome = await nextStep(paths, deps)
  return { exitCode: outcome.exitCode, detail: outcome.detail, handoffFile: outcome.handoffFile }
}

/** 初始化一次 run（preflight 子命令建 state 与 runId/标记）。 */
export function initRun(opts: JourneyOptions): JourneyState {
  const paths = evidencePaths(opts.evidenceDir)
  ensureEvidenceDirs(paths)
  const marker = fullMarker()
  const state = initialState({
    runId: `${marker}-${process.pid}`,
    marker,
    botName: `<创建页预填值> ${marker}`, // 创建页读回后的实际全名以 created-app.json / 证据为准
    instance: { instance: opts.instance, instanceRoot: opts.instanceRoot, adminUrl: opts.adminUrl, accountProfile: opts.accountProfile, started: false },
  })
  saveState(paths, state)
  return state
}

/** `compare`：两份 results.json 的检查名集合相同且全绿才退 0。 */
export async function runCompare(fileA: string, fileB: string): Promise<{ exitCode: number; detail: string }> {
  const checksModule = await import('./checks.ts')
  const a = readJsonSafe(fileA) as unknown as import('./checks.ts').JourneyResults | null
  const b = readJsonSafe(fileB) as unknown as import('./checks.ts').JourneyResults | null
  if (!a || !b) return { exitCode: 2, detail: `results 文件读不出：${!a ? fileA : ''} ${!b ? fileB : ''}` }
  const v = checksModule.compareResults(a, b)
  return { exitCode: v.ok ? 0 : 1, detail: v.detail }
}
