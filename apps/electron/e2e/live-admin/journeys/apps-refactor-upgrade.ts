// POO-339 升级兼容阶段 — 旅程 CLI（真实客户端上的升级前后取证）。
// 子命令：
//   restore          把工作副本还原成备份内容（先确认没有活着的客户端；备份只读），记录旧版文档基线指纹
//   switch           把工作副本切到新版本构建并原地拉起（保留 config/credentials/home/user-data），记录是否落在登录页、是否需要重登
//   verify           在新版本客户端上取证：APPSKILL-10（genui.md 被覆盖）与 APPNAME-07（升级前的应用照常打开）
//   quit             经 CDP menuQuit 干净退出并等进程消失（不删除任何东西）
//   conclude-upgrade 读各步 result.json，对 APPNAME-07 / APPSKILL-10 写结论（passed/failed/not_run/…）
//
// 与现有 apps-refactor.ts 的约定一致：一个 JSON 到 stdout、进度到 stderr，
// 退出码 0 成功 / 1 失败 / 2 用法错误。只引用 ../cdp.ts、../launch.ts、
// apps-refactor-lib.ts（只读使用已导出助手）与本目录 apps-refactor-upgrade-lib.ts；
// 不改任何产品代码，不动别的实例。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets、文件 0600；
// 证据目录必须在仓库之外；不用 launch.ts 启动/stop 本实例；不按进程名杀进程。

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  attachTarget,
  clickAt,
  evaluate,
  redactSecrets,
  screenshot,
  sleep,
} from '../cdp.ts'
import { assertOutsideRepo, LiveAdminError } from '../launch.ts'
import {
  attachAppTarget,
  connectMain,
  defaultRepoRoot,
  ensureDir,
  readSessionPointer,
  readThread,
  screenshotTo,
  writePrivateJson,
} from './apps-refactor-lib.ts'
import {
  UPGRADE_DEFAULTS,
  assertNoLiveClient,
  assertPortFree,
  buildConclusionsOutput,
  buildWrapperConfig,
  clickPaneOpenOnCard,
  clickReloginButtonIfPresent,
  compareDocsDirs,
  detectLandingScreen,
  openHomeRobust,
  fingerprintFile,
  findCanvasTarget,
  installWrapper,
  judgeDocOverride,
  judgeHomeMyApps,
  judgePaneOpen,
  judgePromptReadings,
  judgeSessionCards,
  openProjectSession,
  quitViaCdp,
  readHomeMyAppsDetail,
  readPromptSnapshot,
  restoreWorkingCopy,
  sha256File,
  spawnUpgradedClient,
  updateSessionPointer,
  upgradeInstanceDir,
  type DocsFingerprint,
  type PromptReading,
  type UpgradeConcludeInputs,
} from './apps-refactor-upgrade-lib.ts'

// ------------------------------------------------------------------ CLI 小助手（与 apps-refactor.ts 同款约定；那边未导出，这里自写一份）

const LOG_PREFIX = '[apps-refactor-upgrade]'

function info(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

function parseArgs(argv: string[]): { flags: Map<string, string | null>; positionals: string[] } {
  const flags = new Map<string, string | null>()
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    if (eq > 0) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1))
      continue
    }
    const name = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next)
      i++
    } else {
      flags.set(name, null)
    }
  }
  return { flags, positionals }
}

function requireFlag(flags: Map<string, string | null>, name: string): string {
  const value = flags.get(name)
  if (value === undefined || value === null || value.trim() === '') {
    throw new LiveAdminError('USAGE_ERROR', `缺少 --${name} 参数`, 2)
  }
  return value.trim()
}

function optionalFlag(flags: Map<string, string | null>, name: string, fallback: string): string {
  const value = flags.get(name)
  return value === undefined || value === null || value.trim() === '' ? fallback : value.trim()
}

function parseCount(raw: string, label: string, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须是正整数，收到：${raw}`, 2)
  }
  const value = Number.parseInt(raw, 10)
  if (value < 1 || value > max) {
    throw new LiveAdminError('USAGE_ERROR', `${label} 必须在 1 到 ${max} 之间，收到：${value}`, 2)
  }
  return value
}

/** 各子命令公共的参数解析（instance / instance-root / evidence-dir）。 */
function commonFlags(argv: string[]): {
  repoRoot: string
  instance: number
  instanceRoot: string
  instanceDir: string
  evidenceDir: string | null
  flags: Map<string, string | null>
} {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = flags.has('instance') ? parseCount(requireFlag(flags, 'instance'), '--instance', 99_999) : UPGRADE_DEFAULTS.instance
  const instanceRoot = optionalFlag(flags, 'instance-root', UPGRADE_DEFAULTS.instanceRoot)
  const instanceDir = upgradeInstanceDir(instance, instanceRoot)
  const evidenceRaw = flags.get('evidence-dir')
  const evidenceDir = evidenceRaw !== undefined && evidenceRaw !== null && evidenceRaw.trim() !== '' ? resolve(evidenceRaw.trim()) : null
  return { repoRoot, instance, instanceRoot, instanceDir, evidenceDir, flags }
}

// ------------------------------------------------------------------ restore

async function cmdRestore(argv: string[]): Promise<void> {
  const { repoRoot, instance, instanceRoot, instanceDir, evidenceDir, flags } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'restore 需要 --evidence-dir', 2)
  const backupDir = optionalFlag(flags, 'backup-instance-dir', UPGRADE_DEFAULTS.backupInstanceDir)
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  ensureDir(join(evidenceDir, 'restore'))
  const workingDir = instanceDir
  info(`restore：确认工作副本上没有活着的客户端（${workingDir}）`)
  assertNoLiveClient(workingDir)
  info(`restore：从备份还原（${backupDir} → ${workingDir}；备份只读）`)
  const result = restoreWorkingCopy(backupDir, workingDir)
  info(`restore：还原完成（工作副本 ${result.working_files} 个文件，备份 ${result.backup_files} 个；指纹一致=${result.fingerprints_match ? '是' : '否'}）`)
  writePrivateJson(join(evidenceDir, 'restore', 'result.json'), {
    schema_version: 1,
    phase: 'restore',
    instance,
    instance_root: instanceRoot,
    generated_at: new Date().toISOString(),
    ...result,
    baseline_doc: 'config/docs/genui.md（升级前基线）',
  })
  console.log(JSON.stringify({
    ok: true,
    phase: 'restore',
    working_files: result.working_files,
    baseline_sha256: result.baseline_fingerprint.sha256,
    baseline_canvas_app_occurrences: result.baseline_fingerprint.canvas_app_occurrences,
    fingerprints_match: result.fingerprints_match,
    evidence_dir: evidenceDir,
  }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ switch

async function cmdSwitch(argv: string[]): Promise<void> {
  const { repoRoot, instance, instanceRoot, instanceDir, evidenceDir, flags } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'switch 需要 --evidence-dir', 2)
  const newPort = parseCount(requireFlag(flags, 'new-port'), '--new-port', 65_535)
  const newBuildRoot = optionalFlag(flags, 'new-build-root', UPGRADE_DEFAULTS.newBuildRoot)
  const wrapperTemplate = optionalFlag(flags, 'wrapper-template', UPGRADE_DEFAULTS.wrapperTemplate)
  const expectedSha = optionalFlag(flags, 'expected-main-sha256', UPGRADE_DEFAULTS.newMainSha256)
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  ensureDir(evidenceDir)
  const switchDir = join(evidenceDir, 'switch')
  ensureDir(switchDir)

  const fail = (code: string, message: string, extra: Record<string, unknown> = {}): never => {
    writePrivateJson(join(switchDir, 'result.json'), {
      schema_version: 1,
      phase: 'switch',
      ok: false,
      code,
      message: redactSecrets(message),
      generated_at: new Date().toISOString(),
      ...extra,
    })
    throw new LiveAdminError(code, message, 1)
  }

  // ---- 预检（动任何东西之前）：活进程、端口、新构建文件、sha256
  assertNoLiveClient(instanceDir)
  assertPortFree(newPort)
  const mainBundle = join(newBuildRoot, 'apps', 'electron', 'dist', 'main.cjs')
  const newDocsDir = join(newBuildRoot, 'apps', 'electron', 'dist', 'resources', 'docs')
  const electronBin = join(newBuildRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  for (const file of [mainBundle, electronBin, wrapperTemplate, newDocsDir]) {
    if (!existsSync(file)) fail('NEW_BUILD_MISSING', `新构建素材不存在：${file}`, { new_build_root: newBuildRoot })
  }
  const observedSha = sha256File(mainBundle)
  if (observedSha !== expectedSha) {
    fail('MAIN_SHA_MISMATCH', `新构建 main.cjs 的 sha256 与期望不一致：观测 ${observedSha}，期望 ${expectedSha}（什么都不动）`, { observed_main_sha256: observedSha })
  }
  info(`预检通过：端口 ${newPort} 空闲，新构建 main.cjs sha256 与期望一致`)

  // ---- 换包装入口与配置（不碰 config / credentials / home / user-data）
  const config = buildWrapperConfig(instanceDir, mainBundle, observedSha)
  installWrapper(instanceDir, wrapperTemplate, config)
  info('已换上新版包装入口与 wrapper-config.json（config/credentials/home/user-data 未动）')

  // ---- 原地拉起并等端口
  const spawned = await spawnUpgradedClient({ instanceDir, instance, newBuildRoot, port: newPort })
  info(`客户端已起：pid=${spawned.main_pid}，端口=${spawned.debug_port}`)
  updateSessionPointer(instanceDir, { pid: spawned.main_pid, debug_port: spawned.debug_port, cdp_ws_url: spawned.cdp_ws_url })
  info('session.json 已更新 pid / debug_port / cdp_ws_url（其余字段保留，0600）')

  // ---- 落点观测：登录页还是首页
  let landed: Awaited<ReturnType<typeof detectLandingScreen>> | null = null
  let startupPrompts: PromptReading | null = null
  let reloginRequired = false
  let loginOk: boolean | null = null
  let loginCode: string | null = null
  let afterLaunchShot: string | null = null
  let afterReloginShot: string | null = null
  try {
    const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
    const { main } = await connectMain(pointer.session, 90_000)
    try {
      landed = await detectLandingScreen(main)
      afterLaunchShot = await screenshotTo(main, switchDir, 'after-launch')
      startupPrompts = await readPromptSnapshot(main, 'switch-after-launch')
      info(`升级后落点：${landed.landed_on}（登录卡片=${landed.login_step}，首页标题=${landed.home_title}）`)
      if (landed.landed_on === 'login') {
        // 升级后登录态丢了：先如实记录这个事实，再用仓库现成登录脚本重登（脚本自己管凭据）。
        reloginRequired = true
        info('登录态没有熬过升级（登录卡片或「登录状态已失效」对话框），用仓库 login.ts 重新登录（enterprise）以便继续取证')
        if (landed.relogin_dialog) {
          // 失效对话框要先点它自己的「重新登录」按钮才会出登录卡片。
          const reloginClicked = await clickReloginButtonIfPresent(main)
          info(`失效对话框「重新登录」按钮：${reloginClicked ? '已点，登录卡片出现' : '没点到（登录卡片没出现，login.ts 可能失败）'}`)
          await screenshotTo(main, switchDir, 'relogin-dialog-clicked')
        }
        const loginEvidenceDir = join(switchDir, 'login')
        mkdirSync(loginEvidenceDir, { recursive: true, mode: 0o700 })
        const run = spawnSync('bun', [
          'apps/electron/e2e/live-admin/login.ts',
          '--account', 'enterprise',
          '--instance', String(instance),
          '--instance-root', instanceRoot,
          '--evidence-dir', loginEvidenceDir,
        ], { cwd: repoRoot, encoding: 'utf8', timeout: 360_000 })
        const loginResultFile = join(loginEvidenceDir, 'login-result.json')
        if (existsSync(loginResultFile)) {
          try {
            const parsed = JSON.parse(readFileSync(loginResultFile, 'utf8')) as { ok?: boolean; code?: string }
            loginOk = parsed.ok === true
            loginCode = parsed.ok === true ? null : parsed.code ?? 'LOGIN_FAILED'
          } catch {
            loginOk = false
            loginCode = 'LOGIN_RESULT_UNREADABLE'
          }
        } else {
          loginOk = false
          loginCode = `LOGIN_SCRIPT_EXIT_${run.status ?? 'signal'}`
        }
        info(`重新登录：${loginOk === true ? '成功' : `失败（${loginCode ?? '未知'}）`}`)
        // 重登后重连一次读落点与提示（会话文件没变，pid/端口没变）。
        const again = await connectMain(readSessionPointer(repoRoot, instance, instanceRoot).session, 60_000)
        try {
          const reLanded = await detectLandingScreen(again.main)
          afterReloginShot = await screenshotTo(again.main, switchDir, 'after-relogin')
          startupPrompts = await readPromptSnapshot(again.main, 'switch-after-relogin')
          if (reLanded.landed_on !== 'other') landed = reLanded
        } finally {
          again.cdp.close()
        }
      }
    } finally {
      main.cdp.close()
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail('LANDING_OBSERVE_FAILED', `拉起后观测落点失败：${message}`, {
      pid: spawned.main_pid,
      debug_port: spawned.debug_port,
      observed_main_sha256: observedSha,
    })
  }
  // try 内赋值、catch 必抛：走到这里 landed 一定非空；TS 的 CFA 不跨 try 保留收窄，这里给终值。
  const landing = landed ?? { landed_on: 'other' as const, login_step: false, home_title: false, space_select: false }

  writePrivateJson(join(switchDir, 'result.json'), {
    schema_version: 1,
    phase: 'switch',
    ok: true,
    generated_at: new Date().toISOString(),
    instance,
    instance_dir: instanceDir,
    new_build_root: newBuildRoot,
    new_main_bundle: mainBundle,
    observed_main_sha256: observedSha,
    expected_main_sha256: expectedSha,
    wrapper_config: config,
    untouched_dirs: ['config', 'credentials', 'home', 'user-data'],
    spawned_pid: spawned.spawned_pid,
    pid: spawned.main_pid,
    debug_port: spawned.debug_port,
    cdp_ws_url: spawned.cdp_ws_url,
    client_log: spawned.log_path,
    landed_on: landing.landed_on,
    landing_screen: landing,
    relogin_required: reloginRequired,
    login_ok: loginOk,
    login_code: loginCode,
    startup_prompts: startupPrompts,
    screenshots: { after_launch: afterLaunchShot, after_relogin: afterReloginShot },
    stderr_tail: spawned.stderr_tail,
  })
  console.log(JSON.stringify({
    ok: true,
    phase: 'switch',
    pid: spawned.main_pid,
    debug_port: spawned.debug_port,
    landed_on: landing.landed_on,
    relogin_required: reloginRequired,
    login_ok: loginOk,
    evidence_dir: switchDir,
  }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ verify

async function cmdVerify(argv: string[]): Promise<void> {
  const { repoRoot, instance, instanceRoot, instanceDir, evidenceDir, flags } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'verify 需要 --evidence-dir', 2)
  const newBuildRoot = optionalFlag(flags, 'new-build-root', UPGRADE_DEFAULTS.newBuildRoot)
  const newDocsDir = join(newBuildRoot, 'apps', 'electron', 'dist', 'resources', 'docs')
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const verifyDir = join(evidenceDir, 'verify')
  ensureDir(verifyDir)
  const result: Record<string, unknown> = {
    schema_version: 1,
    phase: 'verify',
    generated_at: new Date().toISOString(),
    instance,
    instance_dir: instanceDir,
    scenarios: {} as Record<string, unknown>,
  }
  const verifyCode = (code: string, error?: unknown): never => {
    result.status = 'error'
    result.error_code = code
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePrivateJson(join(verifyDir, 'result.json'), result)
    throw new LiveAdminError(code, result.error as string, 1)
  }

  // ================= APPSKILL-10：用户目录 genui.md 被新版本覆盖 =================
  let baselineRaw: { baseline_fingerprint?: DocsFingerprint } | null = null
  try {
    baselineRaw = JSON.parse(readFileSync(join(evidenceDir, 'restore', 'result.json'), 'utf8')) as { baseline_fingerprint?: DocsFingerprint }
  } catch { baselineRaw = null }
  const baselineFingerprint = baselineRaw?.baseline_fingerprint ?? null
  const userDoc = join(instanceDir, 'config', 'docs', 'genui.md')
  const newDoc = join(newBuildRoot, 'apps', 'electron', 'dist', 'resources', 'docs', 'genui.md')
  if (!existsSync(userDoc)) verifyCode('USER_DOC_MISSING', new Error(`用户目录文档不存在：${userDoc}`))
  if (!existsSync(newDoc)) verifyCode('NEW_DOC_MISSING', new Error(`新构建文档不存在：${newDoc}`))
  if (!baselineFingerprint) verifyCode('BASELINE_MISSING', new Error('restore/result.json 里没有基线指纹（先跑 restore）'))
  const currentFp = fingerprintFile(userDoc)
  const newFp = fingerprintFile(newDoc)
  const docOverride = judgeDocOverride(currentFp, newFp, baselineFingerprint!)
  const docsSync = compareDocsDirs(join(instanceDir, 'config', 'docs'), newDocsDir)
  ;(result.scenarios as Record<string, unknown>).APPSKILL_10 = {
    doc_override: docOverride,
    docs_sync: docsSync,
    user_doc: userDoc,
    new_doc: newDoc,
  }
  info(`APPSKILL-10：${docOverride.observed}；用户目录 ${docsSync.user_docs_total} 个文档里 ${docsSync.matched_new_build} 个与新构建一致`)

  // ================= APPNAME-07：升级前的应用照常打开 =================
  let conn = await connectMain(readSessionPointer(repoRoot, instance, instanceRoot).session, 60_000)
  // 步骤边界上的连接韧性：打开本机应用等动作可能让 DevTools 的浏览器级 ws 掉一次
  // （2026-12-12 实测），客户端进程本身没事——死了就重连一次再继续。
  const ensureConnection = async (): Promise<void> => {
    const alive = await evaluate(conn.main, 'true').then(() => true).catch(() => false)
    if (alive) return
    try { conn.cdp.close() } catch { /* 已关闭 */ }
    info('CDP 连接已断开，重连（客户端进程本身仍在）…')
    conn = await connectMain(readSessionPointer(repoRoot, instance, instanceRoot).session, 30_000)
  }
  const promptReadings: PromptReading[] = []
  try {
    // ---- ① 首页「我的应用」
    await ensureConnection()
    const homeVia = await openHomeRobust(conn.main)
    info(`回首页（${homeVia.via}）`)
    const homeReading = await readHomeMyAppsDetail(conn.main)
    const homeJudgment = judgeHomeMyApps(homeReading, {
      local: UPGRADE_DEFAULTS.appIdLocal,
      space: UPGRADE_DEFAULTS.appIdSpace,
      localTitle: UPGRADE_DEFAULTS.appLocalTitle,
      spaceTitle: UPGRADE_DEFAULTS.appSpaceTitle,
    })
    const homeShot = await screenshotTo(conn.main, verifyDir, 'home-my-apps')
    promptReadings.push(await readPromptSnapshot(conn.main, 'home'))
    info(`APPNAME-07 ①首页我的应用：${homeJudgment.observed}`)
    result.home_my_apps = { reading: homeReading, judgment: homeJudgment, screenshot: homeShot }

    // ---- ② 点本机项「打开」，断言应用真的打开（按钮可能在折叠线以下：先滚动到可视再点）
    const localOpenTestid = homeReading.local_open_testids.find((t) => t.includes(UPGRADE_DEFAULTS.appIdLocal))
      ?? `home-myapp-local-open-${UPGRADE_DEFAULTS.appIdLocal}`
    const localOpenSelector = `[data-testid="${localOpenTestid}"]`
    const openButtonRectExpr = `(() => { const el = document.querySelector(${JSON.stringify(localOpenSelector)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return null; const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el))); return { x: r.x + r.width / 2, y: r.y + r.height / 2, covered } })()`
    let localAppOpen: { passed: boolean; target_seen: boolean; code?: string | null; open_testid: string; app_screenshot?: string | null; main_screenshot?: string | null; error?: string }
    try {
      let rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(conn.main, openButtonRectExpr)
      // 按钮在视口外（elementFromPoint 返回 null）也算「不可点」，同样先滚进视口。
      if (!rect || rect.covered) {
        await evaluate(conn.main, `(() => { const el = document.querySelector(${JSON.stringify(localOpenSelector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); return true })()`)
        await sleep(600)
        rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(conn.main, openButtonRectExpr)
        if (!rect || rect.covered) {
          await sleep(800)
          rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(conn.main, openButtonRectExpr)
        }
      }
      if (!rect || rect.covered) throw new Error(`打开按钮不在或不可点：${localOpenTestid}${rect ? '（滚动后仍被遮挡）' : ''}`)
      await clickAt(conn.main, rect.x, rect.y)
      const attached = await attachAppTarget(conn.cdp, UPGRADE_DEFAULTS.appIdLocal, 30_000).catch(() => null)
      let appShot: string | null = null
      if (attached) {
        try {
          await screenshot(attached.session, join(verifyDir, 'local-app-open.png'))
          appShot = join(verifyDir, 'local-app-open.png')
        } finally {
          attached.session.cdp.close()
        }
      }
      await ensureConnection()
      const mainShot = await screenshotTo(conn.main, verifyDir, 'local-app-open-main')
      const targetSeen = Boolean(attached)
      localAppOpen = { passed: targetSeen, target_seen: targetSeen, code: targetSeen ? null : 'LOCAL_APP_TARGET_NOT_FOUND', open_testid: localOpenTestid, app_screenshot: appShot, main_screenshot: mainShot }
    } catch (error) {
      localAppOpen = { passed: false, target_seen: false, code: 'LOCAL_APP_OPEN_FAILED', open_testid: localOpenTestid, error: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200) }
      await ensureConnection()
      await screenshotTo(conn.main, verifyDir, 'local-app-open-failed')
    }
    info(`APPNAME-07 ②本机应用打开：目标=${localAppOpen.target_seen ? '在' : '缺'}（按钮 ${localOpenTestid}）`)
    result.local_app_open = localAppOpen

    // ---- ③ 进项目开会话，两张旧版卡片照常内嵌渲染
    let sessionCards: ReturnType<typeof judgeSessionCards> | null = null
    let navigation: Awaited<ReturnType<typeof openProjectSession>> | null = null
    let sessionShot: string | null = null
    try {
      await ensureConnection()
      await openHomeRobust(conn.main)
      navigation = await openProjectSession(conn.main, UPGRADE_DEFAULTS.projectId, UPGRADE_DEFAULTS.sessionId, UPGRADE_DEFAULTS.sessionTitle)
      info(`APPNAME-07 ③进入会话：route 命中=${navigation.route_hit}，点了标题=${navigation.clicked_title}（${navigation.href_tail}）`)
      if (!navigation.route_hit) throw new Error(`没能进入目标会话 ${UPGRADE_DEFAULTS.sessionId}`)
      await sleep(2500)
      const reading = await readThread(conn.main)
      sessionCards = judgeSessionCards(
        reading.webviews.map((w) => ({ appId: w.appId, src_tail: w.src_tail })),
        reading.canvasPlaceholders,
        reading.text,
        { local: UPGRADE_DEFAULTS.appIdLocal, space: UPGRADE_DEFAULTS.appIdSpace },
      )
      sessionShot = await screenshotTo(conn.main, verifyDir, 'session-cards')
      promptReadings.push(await readPromptSnapshot(conn.main, 'session'))
    } catch (error) {
      result.session_step_error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
      await ensureConnection().catch(() => undefined)
      await screenshotTo(conn.main, verifyDir, 'session-step-failed').catch(() => undefined)
    }
    info(`APPNAME-07 ③会话卡片：${sessionCards?.observed ?? '本步失败（见 session_step_error）'}`)
    result.session_navigation = navigation
    result.session_cards = sessionCards
    result.session_screenshot = sessionShot

    // ---- ④ 点「在右侧打开」：右栏页签 + 原生载体 + 画布目标
    let paneOpen: ReturnType<typeof judgePaneOpen> | null = null
    let paneShotMain: string | null = null
    let paneShotApp: string | null = null
    try {
      if (!sessionCards) throw new Error('会话卡片步没跑成，右栏步跳过')
      await ensureConnection()
      const clicked = await clickPaneOpenOnCard(conn.main, UPGRADE_DEFAULTS.appIdSpace)
      if (!clicked.clicked) throw new Error(`没找到「在右侧打开」按钮（appId=${UPGRADE_DEFAULTS.appIdSpace}）`)
      info(`已点「${clicked.label}」（appId=${UPGRADE_DEFAULTS.appIdSpace}），等右栏页签与原生载体…`)
      const tabSelector = `[data-testid^="browser-area-tab-canvas:${UPGRADE_DEFAULTS.sessionId}:${UPGRADE_DEFAULTS.appIdSpace}"]`
      let tabPresent = false
      let nativeSurface = false
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const facts = await evaluate<{ tab: boolean; surface: boolean }>(conn.main, `(() => ({
          tab: Boolean(document.querySelector(${JSON.stringify(tabSelector)})),
          surface: Boolean(document.querySelector('[data-testid="native-canvas-surface"]')),
        }))()`).catch(() => ({ tab: false, surface: false }))
        tabPresent = facts.tab
        nativeSurface = facts.surface
        if (tabPresent && nativeSurface) break
        await sleep(600)
      }
      // 画布目标轮询（右栏原生视图的主进程目标）。
      let canvasTargetInfo = await findCanvasTarget(conn.cdp, UPGRADE_DEFAULTS.appIdSpace)
      const targetDeadline = Date.now() + 20_000
      while (!canvasTargetInfo && Date.now() < targetDeadline) {
        await sleep(600)
        canvasTargetInfo = await findCanvasTarget(conn.cdp, UPGRADE_DEFAULTS.appIdSpace)
      }
      const targetsNow = canvasTargetInfo ? [{ type: canvasTargetInfo.type, url: canvasTargetInfo.url }] : []
      paneOpen = judgePaneOpen({ tab_present: tabPresent, native_surface: nativeSurface }, targetsNow, UPGRADE_DEFAULTS.appIdSpace, UPGRADE_DEFAULTS.sessionId)
      paneShotMain = await screenshotTo(conn.main, verifyDir, 'pane-open-main')
      if (canvasTargetInfo) {
        const attached = await attachTarget(conn.cdp, canvasTargetInfo)
        try {
          await screenshot(attached, join(verifyDir, 'pane-open-app.png'))
          paneShotApp = join(verifyDir, 'pane-open-app.png')
        } finally {
          attached.cdp.close()
        }
      }
      promptReadings.push(await readPromptSnapshot(conn.main, 'pane-open'))
    } catch (error) {
      result.pane_step_error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
      await ensureConnection().catch(() => undefined)
      await screenshotTo(conn.main, verifyDir, 'pane-step-failed').catch(() => undefined)
    }
    info(`APPNAME-07 ④右栏打开：${paneOpen?.observed ?? '本步失败（见 pane_step_error）'}`)
    result.pane_open = paneOpen
    result.pane_screenshots = { main: paneShotMain, app: paneShotApp }

    // ---- ⑤ 提示汇总
    const prompts = judgePromptReadings(promptReadings)
    result.prompts = { judgment: prompts, readings: promptReadings }
    info(`APPNAME-07 ⑤提示与「画布」：${prompts.observed}`)
    ;(result.scenarios as Record<string, unknown>).APPNAME_07 = {
      home_my_apps: homeJudgment,
      local_app_open: localAppOpen,
      session_cards: sessionCards,
      pane_open: paneOpen,
      prompts,
    }
    result.status = 'ok'
    writePrivateJson(join(verifyDir, 'result.json'), result)
    const appname07Passed = Boolean(homeJudgment.passed && localAppOpen.passed && sessionCards?.passed && paneOpen?.passed && prompts.passed)
    console.log(JSON.stringify({
      ok: true,
      phase: 'verify',
      appname_07_passed: appname07Passed,
      appskill_10_passed: docOverride.passed,
      evidence_dir: verifyDir,
    }))
    process.exitCode = 0
  } finally {
    conn.cdp.close()
  }
}

// ------------------------------------------------------------------ quit

async function cmdQuit(argv: string[]): Promise<void> {
  const { repoRoot, instance, instanceRoot, evidenceDir } = commonFlags(argv)
  const result = await quitViaCdp(repoRoot, instance, instanceRoot)
  if (evidenceDir) {
    ensureDir(join(evidenceDir, 'quit'))
    writePrivateJson(join(evidenceDir, 'quit', 'result.json'), {
      schema_version: 1,
      phase: 'quit',
      generated_at: new Date().toISOString(),
      instance,
      instance_root: instanceRoot,
      ...result,
      note: '只退出，不删除任何东西',
    })
  }
  console.log(JSON.stringify({ ok: true, phase: 'quit', pid: result.pid, elapsed_seconds: result.elapsed_seconds, marker_rows_after: result.marker_rows_after }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ conclude-upgrade

async function cmdConcludeUpgrade(argv: string[]): Promise<void> {
  const { repoRoot, evidenceDir } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'conclude-upgrade 需要 --evidence-dir', 2)
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')

  const readJson = (path: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
    } catch { return null }
  }

  const restoreRaw = readJson(join(evidenceDir, 'restore', 'result.json'))
  const switchRaw = readJson(join(evidenceDir, 'switch', 'result.json'))
  const verifyRaw = readJson(join(evidenceDir, 'verify', 'result.json'))
  const quitRaw = readJson(join(evidenceDir, 'quit', 'result.json'))

  const verifyScenarios = (verifyRaw?.scenarios ?? {}) as Record<string, Record<string, unknown>>
  const appskill = (verifyScenarios.APPSKILL_10 ?? {}) as Record<string, unknown>
  const appname = (verifyScenarios.APPNAME_07 ?? {}) as Record<string, unknown>
  const inputs: UpgradeConcludeInputs = {
    restore: restoreRaw
      ? { ran: true, ok: restoreRaw.restored === true, code: restoreRaw.restored === true ? null : 'RESTORE_FAILED' }
      : { ran: false, code: 'RESTORE_NOT_RUN' },
    switch: switchRaw
      ? {
          ran: true,
          ok: switchRaw.ok === true,
          code: switchRaw.ok === true ? null : String(switchRaw.code ?? 'SWITCH_FAILED'),
          relogin_required: typeof switchRaw.relogin_required === 'boolean' ? switchRaw.relogin_required : undefined,
          landed_on: typeof switchRaw.landed_on === 'string' ? switchRaw.landed_on : null,
          login_ok: typeof switchRaw.login_ok === 'boolean' ? switchRaw.login_ok : null,
        }
      : { ran: false, code: 'SWITCH_NOT_RUN' },
    verify: verifyRaw
      ? {
          ran: verifyRaw.status === 'ok',
          code: verifyRaw.status === 'ok' ? null : String(verifyRaw.error_code ?? 'VERIFY_FAILED'),
          doc_override: appskill.doc_override as UpgradeConcludeInputs['verify'] extends { doc_override?: infer T } ? T : never,
          docs_sync: appskill.docs_sync as UpgradeConcludeInputs['verify'] extends { docs_sync?: infer T } ? T : never,
          home_my_apps: appname.home_my_apps as UpgradeConcludeInputs['verify'] extends { home_my_apps?: infer T } ? T : never,
          local_app_open: appname.local_app_open as UpgradeConcludeInputs['verify'] extends { local_app_open?: infer T } ? T : never,
          session_cards: appname.session_cards as UpgradeConcludeInputs['verify'] extends { session_cards?: infer T } ? T : never,
          pane_open: appname.pane_open as UpgradeConcludeInputs['verify'] extends { pane_open?: infer T } ? T : never,
          prompts: appname.prompts as UpgradeConcludeInputs['verify'] extends { prompts?: infer T } ? T : never,
        }
      : { ran: false, code: 'VERIFY_NOT_RUN' },
    quit: quitRaw
      ? { ran: true, ok: quitRaw.ok === true, code: quitRaw.ok === true ? null : 'QUIT_FAILED' }
      : { ran: false, code: 'QUIT_NOT_RUN' },
  }

  const output = buildConclusionsOutput(inputs, new Date().toISOString())
  const outFile = join(evidenceDir, 'upgrade', 'conclusions.json')
  ensureDir(join(evidenceDir, 'upgrade'))
  writePrivateJson(outFile, output)
  console.log(JSON.stringify({
    ok: true,
    phase: 'conclude-upgrade',
    out: outFile,
    conclusions: Object.fromEntries(Object.entries(output.conclusions).map(([id, c]) => [id, c.status])),
    upgrade_side_facts: output.upgrade_side_facts,
  }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ CLI 入口

const USAGE = '用法：bun apps-refactor-upgrade.ts <restore|switch|verify|quit|conclude-upgrade> [参数]（见 README.md）'

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  info(`子命令 ${subcommand || '(缺)'} 开始`)
  try {
    if (subcommand === 'restore') await cmdRestore(argv.slice(1))
    else if (subcommand === 'switch') await cmdSwitch(argv.slice(1))
    else if (subcommand === 'verify') await cmdVerify(argv.slice(1))
    else if (subcommand === 'quit') await cmdQuit(argv.slice(1))
    else if (subcommand === 'conclude-upgrade') await cmdConcludeUpgrade(argv.slice(1))
    else {
      throw new LiveAdminError('USAGE_ERROR', `未知子命令：${subcommand || '(缺)'}`, 2, USAGE)
    }
  } catch (error) {
    const code = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    console.log(JSON.stringify({ ok: false, code, message }))
    console.error(`${LOG_PREFIX} 失败 ${code}：${message}`)
    process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
  }
}

if (import.meta.main) await main()
