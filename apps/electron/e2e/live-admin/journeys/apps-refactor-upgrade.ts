// POO-339 升级兼容阶段 — 旅程 CLI（真实客户端上的升级前后取证）。
// 子命令：
//   restore          把工作副本还原成备份内容（先确认没有活着的客户端；备份只读），记录旧版文档基线指纹
//   switch           把工作副本切到新版本构建并原地拉起（保留 config/credentials/home/user-data），记录是否落在登录页、是否需要重登
//   verify           在新版本客户端上取证：APPSKILL-10（genui.md 被覆盖）与 APPNAME-07（升级前的应用照常打开）
//   quit             经 CDP menuQuit 干净退出并等进程消失（不删除任何东西）
//   conclude-upgrade 读各步 result.json，对 APPNAME-07 / APPSKILL-10 写结论（passed/failed/not_run/…）
//
// 证据纪律：一次升级运行只有一个 run_id —— restore（第一步）生成并持久化到
// <E>/upgrade/run.json（0600），switch / verify / quit / conclude 沿用它（缺 run.json =
// RUN_NOT_STARTED，动实例之前就拒）；重跑 restore 视为新的一次运行，旧 run 的各步
// result.json 挪开为 *.prev-<旧id>.json。每个子命令开始就写 <step>/result.json
// （status:'running' + run_id），任何结局（端口占用、实例在跑、拉起失败、步骤超时）都
// 覆盖落盘；verify 每步做完就持久化。conclude-upgrade 用 run_id（含 run.json 持久化值）
// 与构建 sha256 拒绝混批证据（不一致 = 报错，不是 passed）。
// 机器相关素材（实例根 / 备份 / 新构建 / 包装模板 / 期望 sha256）不再写死在源码缺省里：
// 一律 --参数 或 UPGRADE_ENV 列出的环境变量，缺了就是用法错误（退出码 2）。
//
// 与现有 apps-refactor.ts 的约定一致：一个 JSON 到 stdout、进度到 stderr，
// 退出码 0 成功 / 1 失败 / 2 用法错误。只引用 ../cdp.ts、../launch.ts、
// apps-refactor-lib.ts（只读使用已导出助手）与本目录 apps-refactor-upgrade-lib.ts；
// 不改任何产品代码，不动别的实例。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets、文件 0600；
// 证据目录必须在仓库之外；不用 launch.ts 启动/stop 本实例；不按进程名杀进程；
// 连调试端口之前先核对所有权（pid 活着且命令行带本实例标记）；
// 实例目录与证据目录都要先过备份保护（真实路径互不包含）；
// 共享的 CDP 客户端只 Target.detachFromTarget，绝不 close（那是调用方自己的连接）。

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
import { assertOutsideRepo, LiveAdminError, resolveInstanceDir, stderrTail } from '../launch.ts'
import {
  connectMain,
  defaultRepoRoot,
  ensureDir,
  readSessionPointer,
  screenshotTo,
  writePrivateJson,
} from './apps-refactor-lib.ts'
import {
  UPGRADE_DEFAULTS,
  UPGRADE_ENV,
  assertNoLiveClient,
  assertNotProtected,
  assertPortFree,
  assertSessionOwnership,
  buildConcludeInputs,
  buildConclusionsOutput,
  buildWrapperConfig,
  clickPaneOpenOnCard,
  clickReloginButtonIfPresent,
  compareDocsDirs,
  detachTarget,
  detectLandingScreen,
  fingerprintFile,
  findCanvasTarget,
  gitHeadOf,
  handleInstallConfirmDialog,
  installWrapper,
  judgeAppOpen,
  judgeDocOverride,
  judgeGuestHealth,
  judgeHomeMyApps,
  judgePaneOpen,
  judgePromptReadings,
  judgeRunIdentity,
  judgeSessionCards,
  listTargetFacts,
  newRunId,
  openHomeRobust,
  openProjectSession,
  pickAppOpenGuestFact,
  quitViaCdp,
  readAppOpenDomFacts,
  readGuestHealth,
  readHomeMyAppsDetail,
  readPromptSnapshot,
  readScopedInlineCards,
  readValidatedSessionFile,
  readToastFacts,
  requireUpgradeRunId,
  restoreWorkingCopy,
  sha256File,
  spawnUpgradedClient,
  startUpgradeRun,
  updateSessionPointer,
  type AppOpenDomFact,
  type AppOpenGuestFact,
  type AppOpenTabIdentity,
  type InstallDialogFact,
  type AppOpenTargetFact,
  type AppOpenToastFact,
  type DocsFingerprint,
  type GuestHealthJudgment,
  type PromptReading,
} from './apps-refactor-upgrade-lib.ts'

// ------------------------------------------------------------------ CLI 小助手（与 apps-refactor.ts 同款约定）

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

/**
 * 机器相关素材（实例根 / 备份 / 新构建 / 包装模板 / 期望 sha256）：CLI 参数优先，
 * 其次环境变量；都没有就是用法错误（退出码 2）——源码缺省里不再写死本机路径与一次性 sha。
 */
function resolveMaterial(flags: Map<string, string | null>, flagName: string, envName: string, label: string): string {
  const flag = flags.get(flagName)
  if (flag !== undefined && flag !== null && flag.trim() !== '') return flag.trim()
  const env = (process.env[envName] ?? '').trim()
  if (env !== '') return env
  throw new LiveAdminError('USAGE_ERROR', `缺少 --${flagName}（或环境变量 ${envName}）：${label}不再写死在源码缺省里，请用参数或环境变量提供`, 2)
}

/** 升级子命令都要实例目录；实例根没给（参数与环境变量都没有）→ 用法错误。 */
function requireInstanceDir(repoRoot: string, instance: number, instanceRoot: string): string {
  if (!instanceRoot) {
    throw new LiveAdminError('USAGE_ERROR', `缺少 --instance-root（或环境变量 ${UPGRADE_ENV.instanceRoot}）：升级素材不再写死在源码缺省里`, 2)
  }
  return resolveInstanceDir(repoRoot, instance, instanceRoot)
}

/** 各子命令公共的参数解析（instance / instance-root / evidence-dir）。 */
function commonFlags(argv: string[]): {
  repoRoot: string
  instance: number
  instanceRoot: string
  evidenceDir: string | null
  flags: Map<string, string | null>
} {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = flags.has('instance') ? parseCount(requireFlag(flags, 'instance'), '--instance', 99_999) : UPGRADE_DEFAULTS.instance
  const flagRoot = flags.get('instance-root')
  const instanceRoot = flagRoot !== undefined && flagRoot !== null && flagRoot.trim() !== '' ? flagRoot.trim() : (process.env[UPGRADE_ENV.instanceRoot] ?? '').trim()
  const evidenceRaw = flags.get('evidence-dir')
  const evidenceDir = evidenceRaw !== undefined && evidenceRaw !== null && evidenceRaw.trim() !== '' ? resolve(evidenceRaw.trim()) : null
  return { repoRoot, instance, instanceRoot, evidenceDir, flags }
}

/** 元素中心点 + 遮挡判定的通用表达式（「打开」按钮定位用）。 */
const rectOfSelectorExpr = (selector: string): string => `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return null; const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el))); return { x: r.x + r.width / 2, y: r.y + r.height / 2, covered } })()`

/** 把按钮滚进视口再取中心点（按钮常在折叠线以下，elementFromPoint 拿不到）。 */
async function clickRectWithScroll(mainSession: Parameters<typeof clickAt>[0], selector: string): Promise<{ x: number; y: number }> {
  const scrollExpr = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); return true })()`
  let rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(mainSession, rectOfSelectorExpr(selector))
  if (!rect || rect.covered) {
    await evaluate(mainSession, scrollExpr)
    await sleep(600)
    rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(mainSession, rectOfSelectorExpr(selector))
    if (!rect || rect.covered) {
      await sleep(800)
      rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(mainSession, rectOfSelectorExpr(selector))
    }
  }
  if (!rect || rect.covered) {
    throw new Error(`按钮不在或不可点：${selector}${rect ? '（滚动后仍被遮挡）' : ''}`)
  }
  return { x: rect.x, y: rect.y }
}

// ------------------------------------------------------------------ restore

async function cmdRestore(argv: string[]): Promise<void> {
  const { repoRoot, instance, instanceRoot, evidenceDir, flags } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'restore 需要 --evidence-dir', 2)
  const backupDir = resolveMaterial(flags, 'backup-instance-dir', UPGRADE_ENV.backupDir, '备份目录')
  const instanceDir = requireInstanceDir(repoRoot, instance, instanceRoot)
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  // 备份保护（真实路径比对）：实例目录与证据目录都不得与备份重叠，建任何目录之前先拒绝。
  assertNotProtected(instanceDir, backupDir, '工作副本实例目录')
  assertNotProtected(evidenceDir, backupDir, '证据目录')
  // 一次升级运行只有一个 run_id：restore（第一步）生成并持久化到 <E>/upgrade/run.json（0600）；
  // switch / verify / quit 沿用它。重跑 restore 视为新的一次运行：旧 run 的各步
  // result.json / conclusions.json 挪开为 *.prev-<旧id>.json，绝不被新运行沿用。
  const run_id = newRunId()
  const runStart = startUpgradeRun(evidenceDir, run_id, new Date().toISOString(), { instance, instance_root: instanceRoot })
  if (runStart.previous_run_id) {
    info(`重跑 restore：上一轮运行 ${runStart.previous_run_id} 作废，挪开 ${runStart.archived.length} 个旧结果文件（*.prev-*.json）`)
  }
  info(`升级运行 run_id=${run_id}（<E>/upgrade/run.json）`)
  const restoreDir = join(evidenceDir, 'restore')
  ensureDir(restoreDir)
  const write = (fields: Record<string, unknown>): void => {
    writePrivateJson(join(restoreDir, 'result.json'), {
      schema_version: 1,
      phase: 'restore',
      run_id,
      run_previous_id: runStart.previous_run_id,
      run_archived: runStart.archived.map((entry) => entry.to),
      instance,
      instance_root: instanceRoot,
      working_dir: instanceDir,
      backup_dir: backupDir,
      generated_at: new Date().toISOString(),
      ...fields,
    })
  }
  write({ status: 'running' })
  const fail = (code: string, message: string, extra: Record<string, unknown> = {}): never => {
    write({ status: 'error', ok: false, code, message: redactSecrets(message), ...extra })
    throw new LiveAdminError(code, message, 1)
  }
  try {
    info(`restore：确认工作副本上没有活着的客户端（${instanceDir}）`)
    assertNoLiveClient(instanceDir, instanceRoot)
    info(`restore：从备份还原（${backupDir} → ${instanceDir}；备份只读）`)
    const restore = restoreWorkingCopy(backupDir, instanceDir)
    info(`restore：还原完成（工作副本 ${restore.working_files} 个文件，备份 ${restore.backup_files} 个；指纹一致=${restore.fingerprints_match ? '是' : '否'}）`)
    write({ status: 'ok', ok: true, ...restore, baseline_doc: 'config/docs/genui.md（升级前基线）' })
    console.log(JSON.stringify({
      ok: true,
      phase: 'restore',
      run_id,
      previous_run_id: runStart.previous_run_id,
      archived_previous_results: runStart.archived.length,
      working_files: restore.working_files,
      baseline_sha256: restore.baseline_fingerprint.sha256,
      baseline_canvas_app_occurrences: restore.baseline_fingerprint.canvas_app_occurrences,
      fingerprints_match: restore.fingerprints_match,
      evidence_dir: evidenceDir,
    }))
    process.exitCode = 0
  } catch (error) {
    fail(
      error instanceof LiveAdminError ? error.code : 'RESTORE_FAILED',
      error instanceof Error ? error.message : String(error),
    )
  }
}

// ------------------------------------------------------------------ switch

async function cmdSwitch(argv: string[]): Promise<void> {
  const { repoRoot, instance, instanceRoot, evidenceDir, flags } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'switch 需要 --evidence-dir', 2)
  const newPort = parseCount(requireFlag(flags, 'new-port'), '--new-port', 65_535)
  const newBuildRoot = resolveMaterial(flags, 'new-build-root', UPGRADE_ENV.buildRoot, '新构建工作树')
  const wrapperTemplate = resolveMaterial(flags, 'wrapper-template', UPGRADE_ENV.wrapperTemplate, '新版启动包装模板')
  const expectedSha = resolveMaterial(flags, 'expected-main-sha256', UPGRADE_ENV.mainSha256, '新构建 main.cjs 期望 sha256')
  const backupDir = resolveMaterial(flags, 'backup-instance-dir', UPGRADE_ENV.backupDir, '备份目录')
  const instanceDir = requireInstanceDir(repoRoot, instance, instanceRoot)
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  assertNotProtected(instanceDir, backupDir, '工作副本实例目录')
  assertNotProtected(evidenceDir, backupDir, '证据目录')
  // 一次升级运行只有一个 run_id：沿用 restore 持久化的 <E>/upgrade/run.json。
  // 缺它 = 升级运行没开始，动实例之前就拒绝（RUN_NOT_STARTED，退出码 1）。
  const run_id = requireUpgradeRunId(evidenceDir)
  info(`沿用升级运行 run_id=${run_id}（<E>/upgrade/run.json）`)
  const switchDir = join(evidenceDir, 'switch')
  ensureDir(switchDir)
  const upgradeLogPath = join(instanceDir, 'run', 'client-stderr-upgrade.log')
  const fail: (code: string, message: string, extra?: Record<string, unknown>) => never = (code, message, extra = {}) => {
    writePrivateJson(join(switchDir, 'result.json'), {
      schema_version: 1,
      phase: 'switch',
      status: 'error',
      ok: false,
      code,
      message: redactSecrets(message),
      run_id,
      generated_at: new Date().toISOString(),
      instance,
      instance_root: instanceRoot,
      instance_dir: instanceDir,
      new_build_root: newBuildRoot,
      ...extra,
    })
    throw new LiveAdminError(code, message, 1)
  }
  writePrivateJson(join(switchDir, 'result.json'), {
    schema_version: 1,
    phase: 'switch',
    status: 'running',
    ok: null,
    run_id,
    generated_at: new Date().toISOString(),
    instance,
    instance_root: instanceRoot,
    instance_dir: instanceDir,
    new_build_root: newBuildRoot,
  })

  // ---- 会话文件校验（装新包装 / 拉起之前）：坏掉的 session.json 不能等到 spawn 之后才发现
  const previousSession = ((): ReturnType<typeof readValidatedSessionFile> => {
    try {
      return readValidatedSessionFile(instanceDir)
    } catch (error) {
      fail('SESSION_CORRUPT', `session.json 校验失败（什么都不动）：${error instanceof Error ? error.message : String(error)}`)
    }
  })()

  // ---- 预检（动任何东西之前）：活进程、端口、新构建文件、sha256
  const mainBundle = join(newBuildRoot, 'apps', 'electron', 'dist', 'main.cjs')
  const newDocsDir = join(newBuildRoot, 'apps', 'electron', 'dist', 'resources', 'docs')
  const electronBin = join(newBuildRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  let observedSha = ''
  try {
    assertNoLiveClient(instanceDir, instanceRoot)
    assertPortFree(newPort)
    for (const file of [mainBundle, electronBin, wrapperTemplate, newDocsDir]) {
      if (!existsSync(file)) throw new LiveAdminError('NEW_BUILD_MISSING', `新构建素材不存在：${file}`, 1)
    }
    observedSha = sha256File(mainBundle)
    if (observedSha !== expectedSha) {
      throw new LiveAdminError('MAIN_SHA_MISMATCH', `新构建 main.cjs 的 sha256 与期望不一致：观测 ${observedSha}，期望 ${expectedSha}（什么都不动）`, 1)
    }
  } catch (error) {
    fail(
      error instanceof LiveAdminError ? error.code : 'PRECHECK_FAILED',
      error instanceof Error ? error.message : String(error),
      error instanceof LiveAdminError && error.code === 'MAIN_SHA_MISMATCH' ? { observed_main_sha256: observedSha } : {},
    )
  }
  info(`预检通过：端口 ${newPort} 空闲，新构建 main.cjs sha256 与期望一致`)

  // ---- 换包装入口与配置 → 原地拉起（不碰 config / credentials / home / user-data）
  const config = buildWrapperConfig(instanceDir, mainBundle, observedSha)
  let head = ''
  const spawned = await (async (): Promise<Awaited<ReturnType<typeof spawnUpgradedClient>>> => {
    try {
      installWrapper(instanceDir, wrapperTemplate, config)
      info('已换上新版包装入口与 wrapper-config.json（config/credentials/home/user-data 未动）')
      const result = await spawnUpgradedClient({ instanceDir, instance, newBuildRoot, port: newPort })
      info(`客户端已起：pid=${result.main_pid}，端口=${result.debug_port}`)
      head = gitHeadOf(newBuildRoot)
      // 会话文件换成新构建的事实（sha / head / repo_root），verify 的构建 sha 门槛读它。
      updateSessionPointer(instanceDir, {
        pid: result.main_pid,
        debug_port: result.debug_port,
        cdp_ws_url: result.cdp_ws_url,
        main_bundle_sha256: observedSha,
        head,
        repo_root: resolve(newBuildRoot),
      })
      info('session.json 已更新 pid / debug_port / cdp_ws_url 与新构建的 main_bundle_sha256 / head / repo_root（其余保留，0600）')
      return result
    } catch (error) {
      // 失败走同一条 fail()：result.json 记下现场（含升级客户端日志尾巴），下一次 restore 可以接手。
      fail('SWITCH_LAUNCH_FAILED', `换包装或拉起新构建失败：${error instanceof Error ? error.message : String(error)}`, {
        observed_main_sha256: observedSha,
        stderr_tail: stderrTail(upgradeLogPath) ?? '',
      })
    }
  })()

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
        // 账号档案用 session.json 里记录的那个，不写死。
        reloginRequired = true
        const accountProfile = (previousSession.account_profile ?? '').trim()
        if (!accountProfile) {
          fail('SESSION_PROFILE_MISSING', 'session.json 没有记账号档案（account_profile），升级后的重新登录无法继续', {
            observed_main_sha256: observedSha,
            pid: spawned.main_pid,
            debug_port: spawned.debug_port,
          })
        }
        info(`登录态没有熬过升级（登录卡片或「登录状态已失效」对话框），用仓库 login.ts 以会话记录的账号档案 ${accountProfile} 重新登录以便继续取证`)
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
          '--account', accountProfile,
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
        if (loginOk !== true) {
          // 重登失败 = switch 失败（非零退出）：不能带着未登录的客户端宣布升级成功。
          // 日志尾巴取升级客户端真正写的那份（client-stderr-upgrade.log），不是旧版残留的 client-stderr.log。
          fail('RELOGIN_FAILED', `升级后的重新登录没有成功（${loginCode ?? '未知'}），无法在未登录状态下继续取证`, {
            observed_main_sha256: observedSha,
            pid: spawned.main_pid,
            debug_port: spawned.debug_port,
            relogin_required: true,
            login_ok: loginOk,
            login_code: loginCode,
            login_account_profile: accountProfile,
            stderr_tail: stderrTail(upgradeLogPath) ?? '',
          })
        }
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
    status: 'ok',
    ok: true,
    run_id,
    generated_at: new Date().toISOString(),
    instance,
    instance_dir: instanceDir,
    instance_root: instanceRoot,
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
    session_updated: {
      main_bundle_sha256: observedSha,
      head,
      repo_root: resolve(newBuildRoot),
    },
    login_account_profile: previousSession.account_profile,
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
    run_id,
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
  const { repoRoot, instance, instanceRoot, evidenceDir, flags } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'verify 需要 --evidence-dir', 2)
  const newBuildRoot = resolveMaterial(flags, 'new-build-root', UPGRADE_ENV.buildRoot, '新构建工作树')
  const backupDir = resolveMaterial(flags, 'backup-instance-dir', UPGRADE_ENV.backupDir, '备份目录')
  const newDocsDir = join(newBuildRoot, 'apps', 'electron', 'dist', 'resources', 'docs')
  const instanceDir = requireInstanceDir(repoRoot, instance, instanceRoot)
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  assertNotProtected(instanceDir, backupDir, '工作副本实例目录')
  assertNotProtected(evidenceDir, backupDir, '证据目录')
  // 一次升级运行只有一个 run_id：沿用 restore 持久化的 <E>/upgrade/run.json；
  // 缺它 = 升级运行没开始，动实例之前就拒绝（RUN_NOT_STARTED，退出码 1）。
  const run_id = requireUpgradeRunId(evidenceDir)
  info(`沿用升级运行 run_id=${run_id}（<E>/upgrade/run.json）`)
  const verifyDir = join(evidenceDir, 'verify')
  ensureDir(verifyDir)
  const result: Record<string, unknown> = {
    schema_version: 1,
    phase: 'verify',
    status: 'running',
    run_id,
    generated_at: new Date().toISOString(),
    instance,
    instance_root: instanceRoot,
    instance_dir: instanceDir,
    scenarios: {} as Record<string, unknown>,
  }
  const persist = (): void => {
    writePrivateJson(join(verifyDir, 'result.json'), result)
  }
  persist()
  const verifyCode = (code: string, error?: unknown): never => {
    result.status = 'error'
    result.error_code = code
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    persist()
    throw new LiveAdminError(code, result.error as string, 1)
  }

  try {
    // ---- 所有权核对（决策 7）：连调试端口之前确认会话里的 pid 活着、命令行带本实例标记。
    const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
    assertSessionOwnership(pointer.session)
    // verify 记下「这次取证是在哪个构建上做的」——conclude 用它与 switch 的观测值对账（决策 6）。
    const buildMainSha256 = typeof pointer.session.main_bundle_sha256 === 'string' ? pointer.session.main_bundle_sha256 : null
    result.build_main_sha256 = buildMainSha256
    persist()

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
    persist()

    // ================= APPNAME-07：升级前的应用照常打开 =================
    let conn = await connectMain(pointer.session, 60_000)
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
    const guestHealths: Array<{ step: string; app_id: string | null; judgment: GuestHealthJudgment; screenshot: string | null }> = []
    // 「打开」步的三档结论（本机项 / 空间保存行共用）：not_run = 旅程限制/数据不足，不判 failed。
    type OpenStepStatus = 'passed' | 'failed' | 'not_run'
    interface OpenStepRecord {
      passed: boolean
      status: OpenStepStatus
      target_seen: boolean
      new_target_seen: boolean
      top_tab_active: boolean
      pane_tab_active: boolean
      error_toast: boolean
      code: string | null
      open_testid: string
      observed?: string
      guest_health?: GuestHealthJudgment
      /** 轮询期间看到的安装确认框事实（源码事实：安装路径 POO-237 无确认框，出现即兜底记录）。 */
      install_dialog?: InstallDialogFact
      app_screenshot?: string | null
      main_screenshot?: string | null
      error?: string
    }
    // 「打开」点击后的轮询判定：连接断了就重连再读（共享客户端，只读不关）。
    // 退出条件：判定已通过 / 记 not_run（页签条读不到、同名页签不唯一——再等也不会变）/ 到期。
    // watchInstallDialog：空间保存行打开可能在轮询期间弹确认框，每次迭代先按
    // handleInstallConfirmDialog 的规矩处理（文字含应用名才点确认，否则只记录），不吞掉。
    const pollAppOpen = async (
      identity: AppOpenTabIdentity,
      appTitle: string,
      before: AppOpenTargetFact[],
      timeoutMs = 30_000,
      watchInstallDialog = false,
    ): Promise<{
      judged: ReturnType<typeof judgeAppOpen>
      after: AppOpenTargetFact[]
      dom: AppOpenDomFact
      toasts: AppOpenToastFact[]
      installDialogs: InstallDialogFact[]
    }> => {
      const deadline = Date.now() + timeoutMs
      const installDialogs: InstallDialogFact[] = []
      for (;;) {
        if (watchInstallDialog) {
          try {
            const dialog = await handleInstallConfirmDialog(conn.main, appTitle)
            if (dialog.dialog_seen || dialog.note) installDialogs.push(dialog)
          } catch { /* 读失败不中断轮询；下一轮再试 */ }
        }
        let current: { judged: ReturnType<typeof judgeAppOpen>; after: AppOpenTargetFact[]; dom: AppOpenDomFact; toasts: AppOpenToastFact[]; installDialogs: InstallDialogFact[] }
        try {
          const after = await listTargetFacts(conn.cdp)
          const dom = await readAppOpenDomFacts(conn.main, identity, appTitle)
          const toasts: AppOpenToastFact[] = await readToastFacts(conn.main)
          current = { judged: judgeAppOpen(before, after, { appId: identity.kind === 'gen-ui-app' ? identity.appId : '', title: appTitle, tabIdentity: identity }, dom, toasts), after, dom, toasts, installDialogs }

          // 空间身份复用已有页签时（无新目标、guest 标题还没读），页签一旦激活就不必
          // 干等满窗口——guest 健康在 runOpenStep 里紧接着就查（复审 F3：每次多空等 60s）。
          if (identity.kind === 'product-space-app' && (current.judged as { top_tab_active?: boolean }).top_tab_active === true && !current.judged.error_toast) {
            return { ...current, installDialogs }
          }
        } catch {
          await ensureConnection()
          const after = await listTargetFacts(conn.cdp)
          const dom = await readAppOpenDomFacts(conn.main, identity, appTitle)
          const toasts: AppOpenToastFact[] = await readToastFacts(conn.main)
          current = { judged: judgeAppOpen(before, after, { appId: identity.kind === 'gen-ui-app' ? identity.appId : '', title: appTitle, tabIdentity: identity }, dom, toasts), after, dom, toasts, installDialogs }
        }
        if (current.judged.passed || current.judged.not_run || Date.now() >= deadline) return { ...current, installDialogs }
        await sleep(600)
      }
    }
    // guest（应用本体）健康检查：附着 → 截图 → 读数 → detach（绝不 close 共享客户端）。
    const checkGuest = async (step: string, fact: AppOpenTargetFact, appId: string, expectedTitle: string | null, shotName: string): Promise<GuestHealthJudgment> => {
      const attached = await attachTarget(conn.cdp, { targetId: fact.target_id, type: fact.type, url: fact.url })
      let shot: string | null = null
      let judgment: GuestHealthJudgment
      try {
        const shotFile = join(verifyDir, shotName)
        try {
          await screenshot(attached, shotFile)
          shot = shotFile
        } catch { shot = null }
        judgment = judgeGuestHealth(await readGuestHealth(attached, appId), expectedTitle)
      } finally {
        await detachTarget(attached)
      }
      guestHealths.push({ step, app_id: appId, judgment, screenshot: shot })
      info(`${step} guest 健康检查（appId=${appId}）：${judgment.observed}`)
      return judgment
    }

    // 「打开」步共用执行器（②本机项 / ②b空间保存行）：基线 → 点击 → 轮询判定 →
    // guest 健康 → 终判。三档结论：not_run（构建不带页签标识）不判 failed。
    const runOpenStep = async (opts: {
      appId: string
      appTitle: string
      identity: AppOpenTabIdentity
      openSelector: string
      openTestid: string
      guestStep: string
      guestShot: string
      failedCode: string
      unhealthyCode: string
      openFailedCode: string
      mainShotName: string
      failedShotName: string
      promptStage: string
      /** 空间保存行传 60_000：未安装时要先装（POO-237 无确认安装）再打开。 */
      timeoutMs?: number
    }): Promise<OpenStepRecord> => {
      try {
        // 基线（决策 4）：点击之前的目标清单——passed 不能躺在点击前就在的 guest 上。
        const beforeTargets = await listTargetFacts(conn.cdp)
        const rect = await clickRectWithScroll(conn.main, opts.openSelector)
        await clickAt(conn.main, rect.x, rect.y)
        const { after, dom, toasts, installDialogs } = await pollAppOpen(
          opts.identity,
          opts.appTitle,
          beforeTargets,
          opts.timeoutMs ?? 30_000,
          opts.identity.kind === 'product-space-app',
        )
        // guest 健康检查（决策 5）：gen-ui 按 /genui-apps/ 路径挑；空间按「新目标 →
        // 任一本机运行时 http://127.0.0.1: 目标」挑（复用已有页签时没有新目标，靠
        // guest 文档标题对号）。
        const guestPick = pickAppOpenGuestFact(beforeTargets, after, opts.appId, opts.identity)
        let health: GuestHealthJudgment | null = null
        if (guestPick) {
          health = await checkGuest(opts.guestStep, guestPick, opts.appId, opts.appTitle, opts.guestShot)
        }
        await ensureConnection()
        const mainShot = await screenshotTo(conn.main, verifyDir, opts.mainShotName)
        // 提示快照（决策 10：本步之后多采一份）；读失败 = 本步失败，不吞掉。
        promptReadings.push(await readPromptSnapshot(conn.main, opts.promptStage))
        const guestFact: AppOpenGuestFact | null = health
          ? { target_id: guestPick?.target_id ?? null, title_seen: health.title_seen === true }
          : null
        const final = judgeAppOpen(
          beforeTargets,
          after,
          { appId: opts.appId, title: opts.appTitle, tabIdentity: opts.identity },
          dom,
          toasts,
          guestFact,
        )
        // 应用目标（无论新旧）的 guest 健康必须通过；健康读数缺（没有任何目标）时
        // 判定本身已经过不了。
        const passed = Boolean(final.passed && (health ? health.passed : true))
        const status: OpenStepStatus = final.not_run ? 'not_run' : passed ? 'passed' : 'failed'
        const code = status === 'passed'
          ? null
          : status === 'not_run'
            ? final.not_run_code === 'SPACE_TAB_AMBIGUOUS' ? 'SPACE_ROW_AMBIGUOUS' : 'TOPBAR_TAB_STRIP_NOT_READABLE'
            : final.passed ? opts.unhealthyCode : opts.failedCode
        const dialogSeen = installDialogs.some((d) => d.dialog_seen)
        const dialogClicked = installDialogs.some((d) => d.clicked)
        const dialogNote = installDialogs.map((d) => d.note).filter((n): n is string => Boolean(n)).join('；') || null
        return {
          passed,
          status,
          target_seen: final.target_seen,
          new_target_seen: final.new_target_seen,
          top_tab_active: final.top_tab_active,
          pane_tab_active: final.pane_tab_active,
          error_toast: final.error_toast,
          code,
          open_testid: opts.openTestid,
          observed: final.observed,
          ...(health ? { guest_health: health } : {}),
          ...(dialogSeen ? { install_dialog: { dialog_seen: dialogSeen, clicked: dialogClicked, note: dialogNote } } : {}),
          app_screenshot: health ? join(verifyDir, opts.guestShot) : null,
          main_screenshot: mainShot,
        }
      } catch (error) {
        await ensureConnection().catch(() => undefined)
        await screenshotTo(conn.main, verifyDir, opts.failedShotName).catch(() => undefined)
        return {
          passed: false, status: 'failed', target_seen: false, new_target_seen: false,
          top_tab_active: false, pane_tab_active: false, error_toast: false,
          code: opts.openFailedCode, open_testid: opts.openTestid,
          error: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200),
        }
      }
    }

    try {
      // ---- ① 首页「我的应用」（saved_present 只要有保存行就算；打开目标走 selectSpaceRow）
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
      persist()

      // ---- ② 点本机项「打开」，应用以顶层页签打开（topbar-tab + gen-ui-app-<appId>）
      const localOpenTestid = homeReading.local_open_testids.find((t) => t.includes(UPGRADE_DEFAULTS.appIdLocal))
        ?? `home-myapp-local-open-${UPGRADE_DEFAULTS.appIdLocal}`
      const localAppOpen = await runOpenStep({
        appId: UPGRADE_DEFAULTS.appIdLocal,
        appTitle: UPGRADE_DEFAULTS.appLocalTitle,
        identity: { kind: 'gen-ui-app', appId: UPGRADE_DEFAULTS.appIdLocal },
        openSelector: `[data-testid="${localOpenTestid}"]`,
        openTestid: localOpenTestid,
        guestStep: '②本机应用',
        guestShot: 'local-app-open.png',
        failedCode: 'LOCAL_APP_TARGET_NOT_FOUND',
        unhealthyCode: 'LOCAL_APP_GUEST_UNHEALTHY',
        openFailedCode: 'LOCAL_APP_OPEN_FAILED',
        mainShotName: 'local-app-open-main',
        failedShotName: 'local-app-open-failed',
        promptStage: 'local-app-open',
      })
      info(`APPNAME-07 ②本机应用打开：status=${localAppOpen.status} passed=${localAppOpen.passed}（按钮 ${localOpenTestid}）`)
      result.local_app_open = localAppOpen
      persist()

      // ---- ②b 点空间保存行「打开」（home-myapp-open-<identity>，按 identity 定位，不按标题）。
      // 选择规则（selectSpaceRow）：优先与 会话内嵌空间应用 的 identity/标题唯一对应的那一行；
      // 对应不上且恰好只有一张 → 打开它；多于一张且无法确定 → not_run（SPACE_ROW_AMBIGUOUS），
      // 绝不按标题取第一行、绝不点击。
      let spaceAppOpen: OpenStepRecord
      const spaceSelection = homeJudgment.space_row
      if (spaceSelection.status !== 'selected' || !spaceSelection.identity) {
        spaceAppOpen = {
          passed: false,
          status: 'not_run',
          target_seen: false,
          new_target_seen: false,
          top_tab_active: false,
          pane_tab_active: false,
          error_toast: false,
          code: spaceSelection.status === 'none' ? 'SPACE_ROW_NONE' : 'SPACE_ROW_AMBIGUOUS',
          open_testid: '',
          observed: spaceSelection.reason,
        }
        info(`APPNAME-07 ②b空间应用打开：not_run 不点击（${spaceSelection.reason}）`)
      } else {
        await ensureConnection()
        await openHomeRobust(conn.main)
        spaceAppOpen = await runOpenStep({
          appId: UPGRADE_DEFAULTS.appIdSpace,
          appTitle: UPGRADE_DEFAULTS.appSpaceTitle,
          identity: { kind: 'product-space-app', title: UPGRADE_DEFAULTS.appSpaceTitle },
          timeoutMs: 60_000,
          openSelector: `[data-testid="home-myapp-open-${spaceSelection.identity}"]`,
          openTestid: `home-myapp-open-${spaceSelection.identity}`,
          guestStep: '②b空间应用',
          guestShot: 'space-app-open.png',
          failedCode: 'SPACE_APP_TARGET_NOT_FOUND',
          unhealthyCode: 'SPACE_APP_GUEST_UNHEALTHY',
          openFailedCode: 'SPACE_APP_OPEN_FAILED',
          mainShotName: 'space-app-open-main',
          failedShotName: 'space-app-open-failed',
          promptStage: 'space-app-open',
        })
        info(`APPNAME-07 ②b空间应用打开：status=${spaceAppOpen.status} passed=${spaceAppOpen.passed}（identity=${spaceSelection.identity}）`)
      }
      result.space_app_open = spaceAppOpen
      persist()

      // ---- ③ 进项目开会话，两张旧版卡片照常内嵌渲染（只读本会话且可见的 webview；错误文字只看卡片自身）
      let sessionCards: ReturnType<typeof judgeSessionCards> | null = null
      let navigation: Awaited<ReturnType<typeof openProjectSession>> | null = null
      let sessionShot: string | null = null
      try {
        await ensureConnection()
        await openHomeRobust(conn.main)
        navigation = await openProjectSession(conn.main, UPGRADE_DEFAULTS.projectId, UPGRADE_DEFAULTS.sessionId, UPGRADE_DEFAULTS.sessionTitle)
        info(`APPNAME-07 ③进入会话：route 命中=${navigation.route_hit}，点了标题=${navigation.clicked_title}（${navigation.href_tail}）`)
        if (!navigation.route_hit) throw new Error(`没能进入目标会话 ${UPGRADE_DEFAULTS.sessionId}`)
        // 等读数稳定（短轮询，连续两次一致），不再固定睡 2.5 秒。
        const scoped = await readScopedInlineCards(conn.main, UPGRADE_DEFAULTS.sessionId)
        sessionCards = judgeSessionCards(scoped.webviews, scoped.placeholders, scoped.text, {
          local: UPGRADE_DEFAULTS.appIdLocal,
          space: UPGRADE_DEFAULTS.appIdSpace,
        })
        sessionShot = await screenshotTo(conn.main, verifyDir, 'session-cards')
        promptReadings.push(await readPromptSnapshot(conn.main, 'session'))
        // 每个内嵌 guest（决策 5）：找到对应目标，附着 → 截图 → 健康判定 → detach。
        const allTargets = await listTargetFacts(conn.cdp)
        for (const fact of scoped.webviews) {
          if (!fact.appId) continue
          const expectedTitle = fact.appId === UPGRADE_DEFAULTS.appIdLocal ? UPGRADE_DEFAULTS.appLocalTitle
            : fact.appId === UPGRADE_DEFAULTS.appIdSpace ? UPGRADE_DEFAULTS.appSpaceTitle : null
          const guestFact = allTargets.find((t) => (t.type === 'webview' || t.type === 'page' || t.type === 'iframe')
            && t.url.includes(`/genui-apps/${fact.appId}/index.html`)
            && t.url.includes(`poloSession=${UPGRADE_DEFAULTS.sessionId}`))
          if (!guestFact) {
            guestHealths.push({
              step: '③会话卡片', app_id: fact.appId, screenshot: null,
              judgment: { passed: false, complete: false, not_error_page: false, has_body: false, title_seen: null, observed: 'webview 在 DOM 里但 CDP 目标清单里找不到对应 guest' },
            })
            continue
          }
          const judgment = await checkGuest('③会话卡片', guestFact, fact.appId, expectedTitle, `session-card-${fact.appId}.png`)
          if (!judgment.passed) {
            sessionCards = { ...sessionCards, passed: false, observed: `${sessionCards.observed}；guest 健康检查不过 → ${judgment.observed}` }
          }
        }
        result.session_guest_healths = guestHealths.filter((h) => h.step === '③会话卡片')
      } catch (error) {
        result.session_step_error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
        // guest 检查失败（判定已出但收尾读数挂了）→ 本步按失败计，不吞掉。
        if (sessionCards && !guestHealths.some((h) => h.step === '③会话卡片' && !h.judgment.passed)) {
          sessionCards = { ...sessionCards, passed: false, observed: `${sessionCards.observed}；本步收尾读数失败：${result.session_step_error as string}` }
        }
        await ensureConnection().catch(() => undefined)
        await screenshotTo(conn.main, verifyDir, 'session-step-failed').catch(() => undefined)
      }
      info(`APPNAME-07 ③会话卡片：${sessionCards?.observed ?? '本步失败（见 session_step_error）'}`)
      result.session_navigation = navigation
      result.session_cards = sessionCards
      result.session_screenshot = sessionShot
      persist()

      // ---- ④ 点「在右侧打开」：右栏页签 + 原生载体 + 画布目标 + guest 健康 + 提示快照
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
        // 画布目标轮询（右栏原生视图的主进程目标）。右栏载体是懒重嵌：页签在但
        // webview 可能迟迟不挂——先把右栏页签真实激活一次唤醒它，再轮询
        //（页签旅程 APPTAB-05 在发版构建上遇到过同一时序，加二次附着重试后过关）。
        if (tabPresent) {
          await evaluate(conn.main, `(() => {
            const tab = document.querySelector(${JSON.stringify(tabSelector)})
            if (tab) { tab.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); return true }
            return false
          })()`).catch(() => undefined)
          await sleep(800)
        }
        let canvasTargetInfo = await findCanvasTarget(conn.cdp, UPGRADE_DEFAULTS.appIdSpace)
        const targetDeadline = Date.now() + 45_000
        while (!canvasTargetInfo && Date.now() < targetDeadline) {
          await sleep(600)
          canvasTargetInfo = await findCanvasTarget(conn.cdp, UPGRADE_DEFAULTS.appIdSpace)
        }
        const targetsNow = canvasTargetInfo ? [{ type: canvasTargetInfo.type, url: canvasTargetInfo.url }] : []
        paneOpen = judgePaneOpen({ tab_present: tabPresent, native_surface: nativeSurface }, targetsNow, UPGRADE_DEFAULTS.appIdSpace, UPGRADE_DEFAULTS.sessionId)
        paneShotMain = await screenshotTo(conn.main, verifyDir, 'pane-open-main')
        if (canvasTargetInfo) {
          const attached = await attachTarget(conn.cdp, canvasTargetInfo)
          let paneHealth: GuestHealthJudgment | null = null
          let healthError: string | null = null
          try {
            const shotFile = join(verifyDir, 'pane-open-app.png')
            try {
              await screenshot(attached, shotFile)
              paneShotApp = shotFile
            } catch { paneShotApp = null }
            paneHealth = judgeGuestHealth(await readGuestHealth(attached, UPGRADE_DEFAULTS.appIdSpace), UPGRADE_DEFAULTS.appSpaceTitle)
            guestHealths.push({ step: '④右栏', app_id: UPGRADE_DEFAULTS.appIdSpace, judgment: paneHealth, screenshot: paneShotApp })
          } catch (error) {
            healthError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200)
          } finally {
            // 只 detach，不 close——close 会把调用方共享的浏览器级连接一起关掉（决策 3）。
            await detachTarget(attached)
          }
          if (paneHealth ? !paneHealth.passed : true) {
            const reason = paneHealth ? paneHealth.observed : `右栏 guest 健康读数失败：${healthError ?? '未知'}`
            paneOpen = { ...paneOpen, passed: false, observed: `${paneOpen.observed}；右栏 guest 健康检查不过 → ${reason}` }
          }
        }
        // 提示快照：读失败 = 右栏步失败，不吞掉（决策 3/10）。
        promptReadings.push(await readPromptSnapshot(conn.main, 'pane-open'))
      } catch (error) {
        result.pane_step_error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
        // 右栏判定已出但提示快照/健康读数失败 → 本步按失败计，不吞掉。
        if (paneOpen && paneOpen.passed) {
          paneOpen = { ...paneOpen, passed: false, observed: `${paneOpen.observed}；本步收尾读数失败：${result.pane_step_error as string}` }
        }
        await ensureConnection().catch(() => undefined)
        await screenshotTo(conn.main, verifyDir, 'pane-step-failed').catch(() => undefined)
      }
      info(`APPNAME-07 ④右栏打开：${paneOpen?.observed ?? '本步失败（见 pane_step_error）'}`)
      result.pane_open = paneOpen
      result.pane_screenshots = { main: paneShotMain, app: paneShotApp }
      persist()

      // ---- ⑤ 提示汇总
      const prompts = judgePromptReadings(promptReadings)
      result.prompts = { judgment: prompts, readings: promptReadings }
      result.guest_healths = guestHealths
      info(`APPNAME-07 ⑤提示与「画布」：${prompts.observed}`)
      ;(result.scenarios as Record<string, unknown>).APPNAME_07 = {
        home_my_apps: homeJudgment,
        local_app_open: localAppOpen,
        space_app_open: spaceAppOpen,
        session_cards: sessionCards,
        pane_open: paneOpen,
        prompts,
      }
      result.status = 'ok'
      persist()
      const appname07Passed = Boolean(homeJudgment.passed && localAppOpen.passed && spaceAppOpen.passed && sessionCards?.passed && paneOpen?.passed && prompts.passed)
      console.log(JSON.stringify({
        ok: true,
        phase: 'verify',
        run_id,
        appname_07_passed: appname07Passed,
        local_app_open_status: localAppOpen.status,
        space_app_open_status: spaceAppOpen.status,
        appskill_10_passed: docOverride.passed,
        evidence_dir: verifyDir,
      }))
      process.exitCode = 0
    } finally {
      conn.cdp.close()
    }
  } catch (error) {
    // verifyCode 已落过错误现场（status='error'）→ 原样抛；其余失败在这里补落盘，不留 running。
    if (result.status === 'error') throw error
    const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    result.status = 'error'
    result.error_code = 'VERIFY_STEP_FAILED'
    result.error = message
    persist()
    throw new LiveAdminError('VERIFY_STEP_FAILED', message, 1)
  }
}

// ------------------------------------------------------------------ quit

async function cmdQuit(argv: string[]): Promise<void> {
  const { repoRoot, instance, instanceRoot, evidenceDir, flags } = commonFlags(argv)
  const instanceDir = requireInstanceDir(repoRoot, instance, instanceRoot)
  const backupDir = resolveMaterial(flags, 'backup-instance-dir', UPGRADE_ENV.backupDir, '备份目录')
  assertNotProtected(instanceDir, backupDir, '工作副本实例目录')
  let quitDir: string | null = null
  let run_id: string | null = null
  if (evidenceDir) {
    // 与其余四个子命令一致：证据目录不得落在工作树内（决策 12）。
    assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
    assertNotProtected(evidenceDir, backupDir, '证据目录')
    // 沿用 restore 持久化的运行标识；缺 run.json 在动客户端之前就拒绝（RUN_NOT_STARTED）。
    run_id = requireUpgradeRunId(evidenceDir)
    quitDir = join(evidenceDir, 'quit')
    ensureDir(quitDir)
    writePrivateJson(join(quitDir, 'result.json'), {
      schema_version: 1,
      phase: 'quit',
      status: 'running',
      ok: null,
      run_id,
      generated_at: new Date().toISOString(),
      instance,
      instance_root: instanceRoot,
      instance_dir: instanceDir,
    })
  }
  const failQuit = (code: string, message: string): never => {
    if (quitDir && run_id) {
      writePrivateJson(join(quitDir, 'result.json'), {
        schema_version: 1,
        phase: 'quit',
        status: 'error',
        ok: false,
        code,
        message: redactSecrets(message),
        run_id,
        generated_at: new Date().toISOString(),
        instance,
        instance_root: instanceRoot,
      })
    }
    throw new LiveAdminError(code, message, 1)
  }
  try {
    const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
    // 所有权核对（决策 7）：pid 活着且命令行带本实例标记，才连它的调试端口。
    assertSessionOwnership(pointer.session)
    const quit = await quitViaCdp(repoRoot, instance, instanceRoot)
    if (quitDir && run_id) {
      writePrivateJson(join(quitDir, 'result.json'), {
        schema_version: 1,
        phase: 'quit',
        status: 'ok',
        run_id,
        generated_at: new Date().toISOString(),
        instance,
        instance_root: instanceRoot,
        ...quit,
        note: '只退出，不删除任何东西',
      })
    }
    console.log(JSON.stringify({ ok: true, phase: 'quit', run_id, pid: quit.pid, elapsed_seconds: quit.elapsed_seconds, marker_rows_after: quit.marker_rows_after }))
    process.exitCode = 0
  } catch (error) {
    failQuit(
      error instanceof LiveAdminError ? error.code : 'QUIT_FAILED',
      error instanceof Error ? error.message : String(error),
    )
  }
}

// ------------------------------------------------------------------ conclude-upgrade

async function cmdConcludeUpgrade(argv: string[]): Promise<void> {
  const { repoRoot, evidenceDir } = commonFlags(argv)
  if (!evidenceDir) throw new LiveAdminError('USAGE_ERROR', 'conclude-upgrade 需要 --evidence-dir', 2)
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const backupEnv = (process.env[UPGRADE_ENV.backupDir] ?? '').trim()
  if (backupEnv) assertNotProtected(evidenceDir, backupEnv, '证据目录')

  // run.json 的存在性在创建任何目录/落盘之前核对：缺 run.json = 升级运行没开始，
  // 不能凭空在证据目录里建出 upgrade/result.json（证据纪律：不留 running，也不留空壳）。
  const persistedRunIdEarly = requireUpgradeRunId(evidenceDir)
  const upgradeDir = join(evidenceDir, 'upgrade')
  ensureDir(upgradeDir)
  const run_id = newRunId()
  const writeResult = (fields: Record<string, unknown>): void => {
    writePrivateJson(join(upgradeDir, 'result.json'), {
      schema_version: 1,
      phase: 'conclude-upgrade',
      run_id,
      generated_at: new Date().toISOString(),
      ...fields,
    })
  }
  writeResult({ status: 'running' })

  const readJson = (path: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
    } catch { return null }
  }
  const asString = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value : null

  const restoreRaw = readJson(join(evidenceDir, 'restore', 'result.json'))
  const switchRaw = readJson(join(evidenceDir, 'switch', 'result.json'))
  const verifyRaw = readJson(join(evidenceDir, 'verify', 'result.json'))
  const quitRaw = readJson(join(evidenceDir, 'quit', 'result.json'))
  // 一次升级运行只有一个 run_id：restore 持久化在 <E>/upgrade/run.json（0600），
  // 四步结果都必须带它（存在性已在函数开头核对，这里取值）。
  const persistedRunId = persistedRunIdEarly

  // ---- 混批证据拒绝（决策 6）：restore / switch / verify（quit 在场时也算）必须同一个 run_id
  // 且等于 run.json 持久化的那个，verify 记录的构建 sha256 必须等于 switch 的观测值；
  // 不一致是错误，不是 passed。
  const identity = judgeRunIdentity({
    restore_run_id: restoreRaw ? asString(restoreRaw.run_id) : null,
    switch_run_id: switchRaw ? asString(switchRaw.run_id) : null,
    verify_run_id: verifyRaw ? asString(verifyRaw.run_id) : null,
    quit_run_id: quitRaw ? asString(quitRaw.run_id) : undefined,
    switch_main_sha256: switchRaw ? asString(switchRaw.observed_main_sha256) : null,
    verify_main_sha256: verifyRaw ? asString(verifyRaw.build_main_sha256) : null,
    persisted_run_id: persistedRunId,
  })
  if (!identity.consistent) {
    const message = `证据不属于同一次升级运行：${identity.problems.join('；')}`
    writeResult({ status: 'error', ok: false, code: 'RUN_IDENTITY_MISMATCH', message: redactSecrets(message), problems: identity.problems })
    throw new LiveAdminError('RUN_IDENTITY_MISMATCH', message, 1)
  }

  const inputs = buildConcludeInputs({ restore: restoreRaw, switch: switchRaw, verify: verifyRaw, quit: quitRaw })

  const output = buildConclusionsOutput(inputs, new Date().toISOString())
  const outFile = join(upgradeDir, 'conclusions.json')
  writePrivateJson(outFile, output)
  writeResult({
    status: 'ok',
    ok: true,
    problems: [],
    persisted_run_id: persistedRunId,
    conclusions: Object.fromEntries(Object.entries(output.conclusions).map(([id, c]) => [id, c.status])),
  })
  console.log(JSON.stringify({
    ok: true,
    phase: 'conclude-upgrade',
    run_id,
    persisted_run_id: persistedRunId,
    out: outFile,
    conclusions: Object.fromEntries(Object.entries(output.conclusions).map(([id, c]) => [id, c.status])),
    upgrade_side_facts: output.upgrade_side_facts,
  }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ CLI 入口

const USAGE = '用法：bun apps-refactor-upgrade.ts <restore|switch|verify|quit|conclude-upgrade> [参数]（素材可用 --instance-root / --backup-instance-dir / --new-build-root / --wrapper-template / --expected-main-sha256 或对应环境变量提供；见 README.md）'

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
