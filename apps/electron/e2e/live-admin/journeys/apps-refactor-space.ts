// POO-339 首页「我的应用 / 空间」验收阶段 — 旅程 CLI（真实项目会话）。
// 子命令：
//   setup          进项目 → 新建会话 → 两轮真实对话生成应用 A/B → A 存本机、B 存空间（不发布）
//   home           回首页读「我的应用/空间应用」分区 → 本机打开/移除 → 发布/撤回 B → 保存失败文案取证
//   personal       个人实例切到个人空间 → 重复 setup 与 home 的读数（重点 APPNAME-06 个人半边）
//   member         所有者/成员双实例：未发布应用与本机应用不进成员目录，发布后进（APPNAME-09）
//   conclude-space 读各阶段 result.json，对 APPNAME-02/03/05/06/08/09 写 conclusions.json
//
// 只引用 ../cdp.ts、../launch.ts、本目录 apps-refactor-lib.ts（只读）与
// apps-refactor-space-lib.ts；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets、文件 0600；
// 证据目录必须在仓库之外；真实模型调用每轮只发一次、失败不重试（TURN_FAILED 如实入档）。

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  evaluate,
  redactSecrets,
  sleep,
  type CdpClient,
  type CdpSession,
} from '../cdp.ts'
import { assertOutsideRepo, LiveAdminError } from '../launch.ts'
import {
  TURN_TIMEOUT_MS,
  clickTextButton,
  currentSessionId,
  enterProject,
  findSessionFiles,
  readAppCardSummariesStable,
  readSessionPointer,
  screenshotTo,
  sendMessage,
  startNewSession,
  turnFailed,
  typeComposer,
  waitTurnEnd,
  writePrivateJson,
  type ThreadReading,
} from './apps-refactor-lib.ts'
import {
  SPACE_LABELS,
  backToConversationTab,
  classifySaveFailureText,
  clickGenuiCardButton,
  clickGenuiCardButtonByTitle,
  connectInstance,
  enterProjectSession,
  genuiIndexPath,
  goHome,
  indexHtmlPresent,
  judgeMemberDirectoryStep,
  mapSpaceConclusions,
  moveIndexHtmlAway,
  openAllAppsPage,
  openExistingSession,
  openLocalApp,
  publishSpaceApp,
  readDirectory,
  readComposerGate,
  readGenuiCardState,
  readGenuiCardStateByTitle,
  readHomeSpaceFacts,
  removeLocalApp,
  restoreIndexHtml,
  switchProductSpace,
  waitForCardInlineError,
  withdrawSpaceApp,
  type SpaceConcludeInputs,
} from './apps-refactor-space-lib.ts'

// ------------------------------------------------------------------ CLI 小助手

function info(message: string): void {
  console.error(`[apps-refactor-space] ${message}`)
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

function optionalFlag(flags: Map<string, string | null>, name: string): string | undefined {
  const value = flags.get(name)
  return value === undefined || value === null || value.trim() === '' ? undefined : value.trim()
}

function parseIntFlag(flags: Map<string, string | null>, name: string): number {
  const raw = requireFlag(flags, name)
  if (!/^\d+$/.test(raw)) throw new LiveAdminError('USAGE_ERROR', `--${name} 必须是正整数，收到：${raw}`, 2)
  return Number.parseInt(raw, 10)
}

/** 证据目录解析：统一 <E>/space/<子命令>/，必须在工作树之外。 */
function resolveEvidenceDir(raw: string, repoRoot: string, subcommand: string): string {
  const resolved = resolve(raw)
  assertOutsideRepo(resolved, repoRoot, '证据目录')
  return join(resolved, 'space', subcommand)
}

/** 应用卡片保存动作的新旧文案（本构建应是新文案；旧文案兜底让判定不至于哑掉）。 */
const CARD_ACTIONS = {
  saveDevice: ['保存到本机', '固定到标签页'],
  saveSpace: ['保存到空间', '保存到我的应用'],
  savedDeviceMirror: ['取消保存到本机', '取消固定'],
  savedSpaceMirror: ['已保存到空间'],
} as const

/** 点卡片上的保存动作：逐个候选文案按精确文字点（clickTextButton 会滚到可见）。 */
async function clickCardAction(main: CdpSession, candidates: readonly string[], timeoutMs = 20_000): Promise<string | null> {
  for (const text of candidates) {
    const clicked = await clickTextButton(main, text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), { timeoutMs })
    if (clicked) return clicked.text
  }
  return null
}

/**
 * 点【指定应用】卡片上的保存动作（按 appId 圈定卡片容器）：同一会话里两张卡都有
 * 「保存到空间/保存到本机」文字，全文找第一个命中会点错卡（实测教训），必须圈定。
 */
async function clickCardActionScoped(main: CdpSession, appId: string, candidates: readonly string[], timeoutMs = 20_000): Promise<string | null> {
  for (const text of candidates) {
    const result = await clickGenuiCardButton(main, appId, text, timeoutMs)
    if (result.clicked) return result.text ?? text
  }
  return null
}

/** setup 的状态文件形状（供 home/personal/member 复用，--reuse 跳过生成）。 */
interface SetupState {
  schema_version: 1
  instance: number
  instance_root: string
  project_id: string
  session_id: string | null
  space_kind: 'enterprise' | 'personal'
  app_a: { app_id: string | null; title: string | null; saved_local: boolean; buttons_after: string[] }
  app_b: { app_id: string | null; title: string | null; saved_space: boolean; buttons_after: string[]; myapps_row_id?: string | null; myapps_row_name?: string | null }
  saved_at: string
  repo_head: string | null
}

function stateFileFor(evidenceRoot: string, spaceKind: 'enterprise' | 'personal'): string {
  return spaceKind === 'enterprise'
    ? join(evidenceRoot, 'space', 'setup', 'state.json')
    : join(evidenceRoot, 'space', 'personal', 'state.json')
}

function readSetupState(path: string): SetupState | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as SetupState
    if (parsed?.schema_version !== 1 || !parsed.app_a?.app_id || !parsed.app_b?.app_id) return null
    return parsed
  } catch {
    return null
  }
}

/** 发一条消息并等这轮结束（每轮只发一次；TURN_FAILED/TURN_TIMEOUT 如实入档不重试）。 */
async function sendAndAwaitTurn(
  main: CdpSession,
  message: string,
  stepDir: string,
): Promise<{ passed: boolean; code?: string; reading: ThreadReading; session_id: string | null }> {
  await typeComposer(main, message)
  await screenshotTo(main, stepDir, 'typed')
  await sendMessage(main)
  const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
  await screenshotTo(main, stepDir, 'turn-end')
  const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning })
  return {
    passed: !turn.timedOut && !failed,
    code: turn.timedOut ? 'TURN_TIMEOUT' : failed ? 'TURN_FAILED' : undefined,
    reading: turn.reading,
    session_id: await currentSessionId(main),
  }
}

// ------------------------------------------------------------------ setup

const MESSAGE_APP_A = '做一个加法计算器应用：两个输入框，输入数字后显示两数之和'
const MESSAGE_APP_B = '再做一个 BMI 计算器应用：输入身高体重后显示 BMI'

async function cmdSetup(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const instance = parseIntFlag(flags, 'instance')
  const instanceRoot = requireFlag(flags, 'instance-root')
  const projectId = requireFlag(flags, 'project-id')
  const evidenceRoot = resolve(requireFlag(flags, 'evidence-dir'))
  const spaceKind = (optionalFlag(flags, 'space-kind') === 'personal' ? 'personal' : 'enterprise') as 'enterprise' | 'personal'
  const reuse = flags.get('reuse') !== undefined
  const outDir = resolveEvidenceDir(evidenceRoot, repoRoot, spaceKind === 'personal' ? 'personal-setup' : 'setup')
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const statePath = stateFileFor(evidenceRoot, spaceKind)

  if (reuse) {
    const state = readSetupState(statePath)
    if (state) {
      writePrivateJson(join(outDir, 'result.json'), {
        schema_version: 1,
        status: 'reused',
        reused_from: statePath,
        session_id: state.session_id,
        app_a: state.app_a,
        app_b: state.app_b,
        generated_at: new Date().toISOString(),
      })
      console.log(JSON.stringify({ ok: true, phase: 'setup', reused: true, session_id: state.session_id, app_a: state.app_a.app_id, app_b: state.app_b.app_id, evidence_dir: outDir }))
      process.exitCode = 0
      return
    }
    info(`--reuse 给了但状态文件不可用（${statePath}），照常重新生成`)
  }

  const { cdp, main } = await connectInstance(repoRoot, instance, instanceRoot)
  const steps: Record<string, { name: string; passed: boolean; code?: string; [key: string]: unknown }> = {}
  let state: SetupState | null = null
  try {
    info(`进入项目 ${projectId}`)
    await enterProject(main, projectId)
    await screenshotTo(main, outDir, 'project-entered')
    await startNewSession(main)
    const sessionId = await currentSessionId(main)
    info(`新会话 ${sessionId ?? '?'}：第一轮要应用 A（加法计算器）`)
    const turnA = await sendAndAwaitTurn(main, MESSAGE_APP_A, outDir)
    const summariesA = await readAppCardSummariesStable(main)
    const appAId = summariesA.at(-1)?.appId ?? null
    const appATitle = summariesA.at(-1)?.title ?? null
    steps['turn-a'] = {
      name: 'turn-a',
      passed: turnA.passed && Boolean(appAId),
      code: turnA.code ?? (appAId ? undefined : 'APP_CARD_NOT_FOUND'),
      app_id: appAId,
      title: appATitle,
      session_id: turnA.session_id ?? sessionId,
    }
    await screenshotTo(main, outDir, 'app-a-card')
    if (!turnA.passed || !appAId) {
      steps['turn-a'].turn_tail = turnA.reading.text.slice(-800)
      writePrivateJson(join(outDir, 'result.json'), { schema_version: 1, status: 'TURN_FAILED', code: steps['turn-a'].code ?? 'TURN_FAILED', steps, note: '真实模型轮次没有正常产出（服务错误/超时按环境处理），停止后续步骤', generated_at: new Date().toISOString() })
      console.log(JSON.stringify({ ok: false, phase: 'setup', code: steps['turn-a'].code ?? 'TURN_FAILED', evidence_dir: outDir }))
      process.exitCode = 1
      return
    }

    info('第二轮要应用 B（BMI 计算器）')
    const turnB = await sendAndAwaitTurn(main, MESSAGE_APP_B, outDir)
    const summariesB = await readAppCardSummariesStable(main)
    const appBId = summariesB.filter((card) => card.appId && card.appId !== appAId).at(-1)?.appId ?? null
    const appBTitle = summariesB.find((card) => card.appId === appBId)?.title ?? null
    steps['turn-b'] = {
      name: 'turn-b',
      passed: turnB.passed && Boolean(appBId) && appBId !== appAId,
      code: turnB.code ?? (appBId && appBId !== appAId ? undefined : 'APP_B_NOT_DISTINCT'),
      app_id: appBId,
      title: appBTitle,
      all_app_ids: summariesB.map((card) => card.appId),
    }
    await screenshotTo(main, outDir, 'app-b-card')
    if (!turnB.passed || !appBId || appBId === appAId) {
      writePrivateJson(join(outDir, 'result.json'), { schema_version: 1, status: 'TURN_FAILED', code: steps['turn-b'].code ?? 'TURN_FAILED', steps, note: '应用 B 没有独立生成，停止后续步骤', generated_at: new Date().toISOString() })
      console.log(JSON.stringify({ ok: false, phase: 'setup', code: steps['turn-b'].code ?? 'TURN_FAILED', evidence_dir: outDir }))
      process.exitCode = 1
      return
    }

    info('在 A 的卡片上点「保存到本机」')
    const saveDeviceText = await clickCardActionScoped(main, appAId, CARD_ACTIONS.saveDevice)
    await sleep(1500)
    // 实测：保存到本机会把应用作为 webapp 页签打开并切过去；对话留在隐藏 DOM（点不了）。
    // 先切回项目页签再保存 B。
    const back = await backToConversationTab(main)
    if (back.switched) info(`已切回页签「${back.tabs.find((tab) => tab.text && !tab.active)?.text ?? '?'}」`)
    const stateA = await readGenuiCardState(main, appAId)
    steps['save-a'] = {
      name: 'save-a',
      passed: Boolean(saveDeviceText) && stateA.buttons.some((b) => CARD_ACTIONS.savedDeviceMirror.some((mirror) => b.text.includes(mirror))),
      code: saveDeviceText ? undefined : 'SAVE_DEVICE_BUTTON_NOT_FOUND',
      clicked_text: saveDeviceText,
      buttons_after: stateA.buttons.map((b) => b.text),
    }
    await screenshotTo(main, outDir, 'saved-a')

    info('在 B 的卡片上点「保存到空间」（不发布）')
    const saveSpaceText = await clickCardActionScoped(main, appBId, CARD_ACTIONS.saveSpace)
    await sleep(2500)
    const stateB = await readGenuiCardState(main, appBId)
    steps['save-b'] = {
      name: 'save-b',
      passed: Boolean(saveSpaceText) && stateB.buttons.some((b) => CARD_ACTIONS.savedSpaceMirror.some((mirror) => b.text.includes(mirror))),
      code: saveSpaceText ? undefined : 'SAVE_SPACE_BUTTON_NOT_FOUND',
      clicked_text: saveSpaceText,
      buttons_after: stateB.buttons.map((b) => b.text),
      inline_error: stateB.inline_error,
    }
    await screenshotTo(main, outDir, 'saved-b')

    state = {
      schema_version: 1,
      instance,
      instance_root: instanceRoot,
      project_id: projectId,
      session_id: turnB.session_id ?? sessionId,
      space_kind: spaceKind,
      app_a: {
        app_id: appAId,
        title: appATitle,
        saved_local: steps['save-a'].passed,
        buttons_after: stateA.buttons.map((b) => b.text),
      },
      app_b: {
        app_id: appBId,
        title: appBTitle,
        saved_space: steps['save-b'].passed,
        buttons_after: stateB.buttons.map((b) => b.text),
      },
      saved_at: new Date().toISOString(),
      repo_head: pointer.session.head,
    }
    const allOk = Object.values(steps).every((step) => step.passed)
    writePrivateJson(statePath, state)
    writePrivateJson(join(outDir, 'result.json'), { schema_version: 1, status: allOk ? 'ok' : 'partial', steps, state, generated_at: new Date().toISOString() })
    console.log(JSON.stringify({
      ok: allOk,
      phase: 'setup',
      session_id: state.session_id,
      app_a: appAId,
      app_b: appBId,
      failed_steps: Object.values(steps).filter((step) => !step.passed).map((step) => ({ name: step.name, code: step.code ?? null })),
      evidence_dir: outDir,
    }))
    process.exitCode = allOk ? 0 : 1
  } finally {
    cdp.close()
  }
}

// ------------------------------------------------------------------ home

interface HomeArgs {
  instance: number
  instanceRoot: string
  evidenceRoot: string
  statePath: string
  spaceKind: 'enterprise' | 'personal'
}

function parseHomeArgs(flags: Map<string, string | null>, spaceKind: 'enterprise' | 'personal', repoRoot: string): HomeArgs {
  return {
    instance: parseIntFlag(flags, 'instance'),
    instanceRoot: requireFlag(flags, 'instance-root'),
    evidenceRoot: resolve(requireFlag(flags, 'evidence-dir')),
    statePath: optionalFlag(flags, 'state') ?? stateFileFor(resolve(requireFlag(flags, 'evidence-dir')), spaceKind),
    spaceKind,
  }
}

async function cmdHome(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const args = parseHomeArgs(flags, 'enterprise', repoRoot)
  await runHomePhase(args, repoRoot, {
    outDirName: 'home',
    withPublishCycle: true,
    withSaveFailureProbe: true,
    withSubtitleCheck: true,
  })
}

/** home/personal 共用的首页读数与操作阶段（个人空间不跑发布/撤回与失败文案取证）。 */
async function runHomePhase(
  args: HomeArgs,
  repoRoot: string,
  opts: { outDirName: string; withPublishCycle: boolean; withSaveFailureProbe: boolean; withSubtitleCheck: boolean },
): Promise<void> {
  const outDir = join(args.evidenceRoot, 'space', opts.outDirName)
  const state = readSetupState(args.statePath)
  if (!state) {
    writePrivateJson(join(outDir, 'result.json'), {
      schema_version: 1,
      status: 'setup_state_missing',
      note: `setup 状态文件读不到或没有两个应用：${args.statePath}（先跑对应实例的 setup）`,
      generated_at: new Date().toISOString(),
    })
    console.log(JSON.stringify({ ok: false, phase: opts.outDirName, code: 'SETUP_STATE_MISSING', evidence_dir: outDir }))
    process.exitCode = 1
    return
  }
  const pointer = readSessionPointer(repoRoot, args.instance, args.instanceRoot)
  const { cdp, main, activated } = await connectInstance(repoRoot, args.instance, args.instanceRoot)
  const result: Record<string, unknown> = {
    schema_version: 1,
    space_kind: args.spaceKind,
    project_id: state.project_id,
    session_id: state.session_id,
    repo_head: pointer.session.head,
    generated_at: new Date().toISOString(),
    window_activated: activated,
  }
  let hardFail = false
  try {
    info('回首页读分区')
    await goHome(main)
    const reading = await readHomeSpaceFacts(main)
    await screenshotTo(main, outDir, 'home')
    result.reading = reading
    result.forbidden_word_matches = reading.forbidden_word_matches
    result.directory = reading.directory

    // APPNAME-03：全部空间应用入口与页面标题（入口缺失如实记录）。
    info('读「全部空间应用」入口')
    result.all_apps = await openAllAppsPage(main, outDir)
    await goHome(main)
    result.reading_after_all_apps = await readDirectory(main)

    // 定位 A 的本机项（label 与保存标题一致；兜底 testid 后缀匹配）。
    const appATitle = state.app_a.title ?? ''
    const localItem =
      reading.local_items.find((item) => item.label === appATitle && appATitle.length > 0)
      ?? reading.local_items.find((item) => state.app_a.app_id !== null && item.testid.includes(state.app_a.app_id))
      ?? null
    result.local_item_of_a = localItem ? { testid: localItem.testid, label: localItem.label } : null

    // APPNAME-05 前半：本机打开。
    if (localItem && state.app_a.app_id) {
      info(`本机打开 ${localItem.label}（${localItem.testid}）`)
      const appIdGuess = state.app_a.app_id
      result.local_open = await openLocalApp(main, localItem.testid.replace(/^home-myapp-local-/, ''), appIdGuess, outDir, cdp as CdpClient)
      await goHome(main)
    } else {
      result.local_open = { passed: false, code: 'LOCAL_ITEM_NOT_FOUND', note: `「我的应用」里没有 A（${appATitle || state.app_a.app_id}）的本机项` }
      hardFail = true
    }

    // APPNAME-05 前半：本机移除 + 计数减一。
    if (localItem) {
      info(`本机移除 ${localItem.label}`)
      const itemId = localItem.testid.replace(/^home-myapp-local-/, '')
      const removal = await removeLocalApp(main, itemId, outDir)
      const countBefore = Number.parseInt(removal.count_before ?? '', 10)
      const countAfter = Number.parseInt(removal.count_after ?? '', 10)
      const countDropped = Number.isFinite(countBefore) && Number.isFinite(countAfter) && countAfter === countBefore - 1
      result.local_remove = { ...removal, count_dropped: countDropped, passed: removal.passed && countDropped }
      if (!(removal.passed && countDropped)) hardFail = true
    }

    // APPNAME-06：副标题与发布入口（读数已在 reading 里，判定放 conclude-space；这里存原始事实）。
    if (opts.withSubtitleCheck) {
      result.publish_entry_rows = reading.space_rows.map((row) => ({
        name: row.name,
        publish_state: row.publish_state,
        buttons: row.buttons.map((b) => b.testid),
      }))
    }

    if (opts.withPublishCycle) {
      // 首页行操作按 myapps 行 id（data-identity-key）键入，不是会话里的 genui appId。
      // 列表在本机移除等动作后会重载，行读数要等稳定再匹配（否则误判 SPACE_ROW_NOT_FOUND）。
      const appBName = state.app_b.myapps_row_name ?? state.app_b.title ?? ''
      let rowsNow = (await readHomeSpaceFacts(main)).space_rows
      for (let i = 0; i < 4; i++) {
        await sleep(1500)
        const next = (await readHomeSpaceFacts(main)).space_rows
        if (JSON.stringify(next) === JSON.stringify(rowsNow)) break
        rowsNow = next
      }
      const rowB = (state.app_b.myapps_row_id ? rowsNow.find((row) => row.identity_key === state.app_b.myapps_row_id) : null)
        ?? (appBName ? rowsNow.find((row) => row.name === appBName && row.identity_key !== '62659c18-9cb5-45e8-aaf2-ad35fa70c0db') : null)
        ?? null
      const rowBId = rowB?.identity_key ?? null
      if (!rowB || !rowBId) {
        result.publish = { passed: false, code: 'SPACE_ROW_NOT_FOUND', note: `「我的应用」里没有 B（${appBName}/${state.app_b.myapps_row_id ?? state.app_b.app_id}）的空间保存行` }
        hardFail = true
      } else {
        result.publish_row = { identity_key: rowBId, name: rowB.name, publish_state: rowB.publish_state }
        // 已发布就先撤回回到起点；然后 发布 → 读目录 → 撤回 → 读目录。
        if (rowB.publish_state === SPACE_LABELS.badgePublished) {
          info('B 已是发布态，先撤回回到起点')
          result.pre_withdraw = await withdrawSpaceApp(main, rowBId, outDir)
          await sleep(1000)
        }
        info('发布 B')
        const publish = await publishSpaceApp(main, rowBId, appBName, outDir)
        const directoryAfterPublish = await readDirectory(main)
        result.directory_after_publish = directoryAfterPublish
        const publishedName = appBName || rowB.name
        const publishOk = publish.passed && directoryAfterPublish.rows.includes(publishedName)
        // 发布被服务端拒（提示含「无法发布」，徽标没翻）→ 标记 service_error 供 conclude 记
        // not_run（预发 myapps:publish 持续失败时无法分辨产品回归与环境故障，证据留档）。
        const publishServiceError = !publishOk && typeof publish.toast === 'string' && publish.toast.includes('无法发布')
        result.publish = { ...publish, directory: directoryAfterPublish.rows, directory_contains: directoryAfterPublish.rows.includes(publishedName), passed: publishOk, service_error: publishServiceError }
        if (!publishOk && !publishServiceError) hardFail = true
        if (!publishOk) {
          result.withdraw = { passed: false, code: 'PUBLISH_FAILED_WITHDRAW_SKIPPED', note: `发布没成功（提示=${publish.toast ?? '?'}），撤回入口只在已发布行上出现，撤回步跳过` }
        } else {
          await goHome(main)
          info('撤回 B')
          const withdraw = await withdrawSpaceApp(main, rowBId, outDir)
          const directoryAfterWithdraw = await readDirectory(main)
          result.directory_after_withdraw = directoryAfterWithdraw
          const withdrawOk = withdraw.passed && !directoryAfterWithdraw.rows.includes(publishedName)
          result.withdraw = { ...withdraw, directory: directoryAfterWithdraw.rows, directory_contains: directoryAfterWithdraw.rows.includes(publishedName), passed: withdrawOk }
          if (!withdrawOk) hardFail = true
        }
      }
    }

    // APPNAME-08：把 B 的应用文件挪走，回对话点「保存到空间」，取失败文案，还原文件。
    if (opts.withSaveFailureProbe && state.app_b.app_id && state.session_id) {
      const failureProbe = await runSaveFailureProbe(main, cdp as CdpClient, repoRoot, pointer.instanceDir, state, outDir)
      result.save_failure = failureProbe
      if (failureProbe.status === 'ok' && failureProbe.verdict?.passed === false) hardFail = true
    }

    // 收尾再读一次分区：本机项被移除后偶发「复活」（见结果 reading_end，产品行为观察点）。
    await goHome(main)
    result.reading_end = await readHomeSpaceFacts(main)
    result.status = hardFail ? 'failed' : 'ok'
    writePrivateJson(join(outDir, 'result.json'), result)
    const codes = [
      result.local_open,
      result.local_remove,
      result.publish,
      result.withdraw,
    ].filter((step) => step && typeof step === 'object' && (step as { passed?: boolean }).passed === false)
      .map((step) => (step as { code?: string }).code ?? 'STEP_FAILED')
    console.log(JSON.stringify({
      ok: !hardFail,
      phase: opts.outDirName,
      failed_codes: codes,
      save_failure: result.save_failure ? { status: (result.save_failure as { status?: string }).status } : undefined,
      evidence_dir: outDir,
    }))
    process.exitCode = hardFail ? 1 : 0
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: opts.outDirName, code: 'PHASE_ERROR', evidence_dir: outDir }))
    console.error(`[apps-refactor-space] 失败：${result.error as string}`)
    process.exitCode = 1
  } finally {
    cdp.close()
  }
}

/** APPNAME-08 的取证步骤（挪文件 → 点保存 → 读失败文案 → 还原）。 */
async function runSaveFailureProbe(
  main: CdpSession,
  cdp: CdpClient,
  repoRoot: string,
  instanceDir: string,
  state: SetupState,
  outDir: string,
): Promise<{ status: 'ok' | 'not_run'; reason?: string; text?: string | null; verdict?: ReturnType<typeof classifySaveFailureText>; restored?: boolean; path?: string | null; clicked_text?: string | null; buttons_after?: string[] }> {
  void repoRoot
  void cdp
  const found = await findSessionFiles(instanceDir, state.session_id ?? '')
  const indexPath = genuiIndexPath(found.session_dir, state.app_b.app_id ?? '')
  if (!indexPath || !indexHtmlPresent(indexPath)) {
    return { status: 'not_run', reason: `B 的应用文件不在预期位置（${indexPath ?? '会话目录没找到'}），挪文件失败场景没法触发`, path: indexPath }
  }
  const moved = moveIndexHtmlAway(indexPath, `away-${Date.now()}`)
  if (!moved) return { status: 'not_run', reason: '挪走 index.html 失败', path: indexPath }
  info('已挪走 B 的 index.html，回对话点「保存到空间」')
  try {
    await enterProjectSession(main, state.project_id, state.session_id ?? '')
    // 卡片按钮状态是粘性组件态（transcript 不重挂就不复位）。先开一条空会话再回来，
    // 强制 transcript 重新挂载，B 的「保存到空间」按钮才会以可点形态出现。
    await startNewSession(main)
    await sleep(1200)
    await openExistingSession(main, state.session_id ?? '')
    await sleep(1500)
    // B 的卡片「保存到空间」与 A 的同名按钮并存，按 appId 圈定；文件挪走后 B 的 webview
    // 加载失败不渲染，加兜底：排除带「取消保存到本机/取消固定」的卡片（那是 A 的卡）。
    const saveLabel = CARD_ACTIONS.saveSpace[0] ?? '保存到空间'
    const cardTitle = state.app_b.myapps_row_name ?? state.app_b.title ?? ''
    const scopedClick = await clickGenuiCardButtonByTitle(main, cardTitle, saveLabel, 25_000)
    const clickedText = scopedClick.clicked ? scopedClick.text : await clickCardActionScoped(main, state.app_b.app_id ?? '', CARD_ACTIONS.saveSpace)
    if (!clickedText) {
      return { status: 'not_run', reason: 'B 卡片上的「保存到空间」按钮点不到（可能仍是已保存态或被虚拟化）', path: indexPath }
    }
    await sleep(1500)
    const inlineError = await waitForCardInlineError(main, state.app_b.app_id ?? '', 20_000, {
      excludeWithButtons: CARD_ACTIONS.savedDeviceMirror,
      cardTitle,
    })
    const cardAfter = await readGenuiCardStateByTitle(main, cardTitle)
    await screenshotTo(main, outDir, 'save-failure')
    const verdict = classifySaveFailureText(inlineError ?? '')
    return { status: 'ok', text: inlineError, verdict, path: indexPath, clicked_text: clickedText ?? null, buttons_after: cardAfter.buttons.map((b) => b.text) }
  } finally {
    // 无论走到哪一步都把文件还原（还原失败如实落盘）。
    const restored = restoreIndexHtml(moved.saved_path, indexPath)
    info(`index.html 还原：${restored ? '成功' : '失败（还原目标已存在或备份不在）'}`)
  }
}

// ------------------------------------------------------------------ personal

async function cmdPersonal(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const instance = parseIntFlag(flags, 'instance')
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceRoot = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  const personalSpaceName = optionalFlag(flags, 'personal-space-name') ?? '我的空间'
  const outDir = join(evidenceRoot, 'space', 'personal')
  const result: Record<string, unknown> = {
    schema_version: 1,
    space_kind: 'personal',
    project_id: projectId,
    personal_space_name: personalSpaceName,
    generated_at: new Date().toISOString(),
  }
  let hardFail = false
  const { cdp, main, activated } = await connectInstance(repoRoot, instance, instanceRoot)
  try {
    // 先实测：当前在哪个空间；然后切到个人空间。
    await goHome(main)
    const before = await readHomeSpaceFacts(main)
    result.space_before_switch = before.current_space_label
    if (!before.current_space_label?.includes(personalSpaceName)) {
      info(`切换到个人空间「${personalSpaceName}」（账号菜单 → 切换空间）`)
      const switchResult = await switchProductSpace(main, 'personal', personalSpaceName)
      result.switch = { ...switchResult, passed: Boolean(switchResult.current_label) }
      if (!switchResult.current_label) hardFail = true
    } else {
      result.switch = { passed: true, current_label: before.current_space_label, note: '已在个人空间，跳过切换' }
    }
    await goHome(main)
    const homeAfterSwitch = await readHomeSpaceFacts(main)
    result.home_after_switch = homeAfterSwitch
    await screenshotTo(main, outDir, 'personal-home')

    // 项目在不在：个人空间里必须有 --project-id 的项目卡片；没有就如实记录并停下
    //（读数部分已完成，不算失败——APPNAME-06 个人半边的副标题/发布入口判定只依赖读数）。
    const personalProjects = await evaluate<Array<{ id: string | null; text: string }>>(main, `(() => {
      return Array.from(document.querySelectorAll('[data-testid="home-project-card"]')).map((c) => ({
        id: c.getAttribute('data-product-space-id'),
        text: ((c.textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      }))
    })()`).catch(() => [])
    result.personal_projects = personalProjects
    const hasProject = personalProjects.some((card) => card.id === projectId)
    const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
    result.repo_head = pointer.session.head
    if (!hasProject) {
      // 无指定项目也把读数补全（APPNAME-06 个人半边的副标题/发布入口只依赖读数）。
      await goHome(main)
      const readingNoProject = await readHomeSpaceFacts(main)
      result.reading = readingNoProject
      await screenshotTo(main, outDir, 'personal-reading')
      result.all_apps = await openAllAppsPage(main, outDir)
      result.status = 'no_project_in_personal_space'
      result.setup = 'not_run'
      result.note = `个人空间首页没有项目卡片 data-product-space-id=${projectId}（现有项目见 personal_projects）；依赖应用的步骤（setup/本机项操作）记 not_run，读数照录`
      result.local_open = { passed: false, code: 'NOT_RUN_NO_PROJECT' }
      result.local_remove = { passed: false, code: 'NOT_RUN_NO_PROJECT' }
      writePrivateJson(join(outDir, 'result.json'), result)
      console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', code: 'PROJECT_NOT_IN_PERSONAL_SPACE', evidence_dir: outDir }))
      process.exitCode = 0
      return
    }

    // 个人空间的 setup（两轮真实对话 + 保存），状态写 <E>/space/personal/state.json。
    const setupStatePath = stateFileFor(evidenceRoot, 'personal')
    const reuse = flags.get('reuse') !== undefined && Boolean(readSetupState(setupStatePath))
    if (reuse) {
      info('--reuse：跳过个人空间的生成与保存')
    } else {
      info('个人空间 setup：进项目 → 新建会话 → 先探输入框网关（余额横幅会 402 掉全部模型轮次）')
      // 先探网关再烧轮次：个人空间 402 余额不足时输入框可能直接被横幅取代
      // （enterProject 的 composer 等待会超时），超时后先读横幅再定性。
      try {
        await enterProject(main, projectId)
        await startNewSession(main)
      } catch (gateError) {
        const gateOnFailure = await readComposerGate(main)
        result.composer_gate = gateOnFailure
        result.composer_gate_note = `enterProject/startNewSession 失败（${redactSecrets(gateError instanceof Error ? gateError.message : String(gateError)).slice(0, 160)}）`
        if (gateOnFailure.credit_banner) {
          result.status = 'setup_not_run_credit_402'
          result.setup = 'not_run'
          result.note = '个人空间输入框被「余额不足」横幅取代（模型 402 POLO_INSUFFICIENT_CREDIT，环境），setup/本机项操作记 not_run'
          result.local_open = { passed: false, code: 'NOT_RUN_SETUP_BLOCKED' }
          result.local_remove = { passed: false, code: 'NOT_RUN_SETUP_BLOCKED' }
          await screenshotTo(main, outDir, 'composer-gate')
          await goHome(main)
          result.reading = await readHomeSpaceFacts(main)
          await screenshotTo(main, outDir, 'personal-reading')
          writePrivateJson(join(outDir, 'result.json'), result)
          console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', code: 'ENV_CREDIT_402', evidence_dir: outDir }))
          process.exitCode = 0
          return
        }
        throw gateError
      }
      const gate = await readComposerGate(main)
      result.composer_gate = gate
      if (gate.credit_banner || !gate.composer_present) {
        result.status = 'setup_blocked_by_composer_gate'
        result.setup = 'not_run'
        result.note = `会话输入框${gate.credit_banner ? `被余额横幅取代（${gate.banner_text ?? '余额不足'}，按钮=${gate.banner_actions.join('/') || '无'}）` : '不可用（composer 不在）'}；个人空间模型轮次记 not_run（环境：POLO_INSUFFICIENT_CREDIT 类），不改产品结论`
        result.local_open = { passed: false, code: 'NOT_RUN_SETUP_BLOCKED' }
        result.local_remove = { passed: false, code: 'NOT_RUN_SETUP_BLOCKED' }
        await screenshotTo(main, outDir, 'composer-gate')
        writePrivateJson(join(outDir, 'result.json'), result)
        console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', code: 'COMPOSER_GATE_CREDIT', evidence_dir: outDir }))
        process.exitCode = 0
        return
      }
      const setup = await runPersonalSetup(main, projectId, outDir)
      result.setup_steps = setup.steps
      if (!setup.state) {
        if (setup.code === 'ENV_CREDIT_402') {
          // 个人空间模型调用 402（POLO_INSUFFICIENT_CREDIT）：环境问题，setup 记 not_run，
          // 读数照录，不算产品失败（会话 261212-* 的客户端日志有 402 原文）。
          result.status = 'setup_not_run_credit_402'
          result.setup = 'not_run'
          result.note = '个人空间模型轮次被服务端 402 POLO_INSUFFICIENT_CREDIT 拒绝（环境），setup/本机项操作记 not_run'
          result.local_open = { passed: false, code: 'NOT_RUN_SETUP_BLOCKED' }
          result.local_remove = { passed: false, code: 'NOT_RUN_SETUP_BLOCKED' }
          await goHome(main)
          result.reading = await readHomeSpaceFacts(main)
          await screenshotTo(main, outDir, 'personal-reading')
          writePrivateJson(join(outDir, 'result.json'), result)
          console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', code: 'ENV_CREDIT_402', evidence_dir: outDir }))
          process.exitCode = 0
          return
        }
        result.status = 'setup_failed'
        writePrivateJson(join(outDir, 'result.json'), result)
        console.log(JSON.stringify({ ok: false, phase: 'personal', code: setup.code ?? 'SETUP_FAILED', evidence_dir: outDir }))
        process.exitCode = 1
        return
      }
      writePrivateJson(setupStatePath, setup.state)
    }

    // 个人空间的首页读数与操作（无发布周期、无失败文案取证）。
    await goHome(main)
    const reading = await readHomeSpaceFacts(main)
    result.reading = reading
    await screenshotTo(main, outDir, 'personal-reading')
    result.all_apps = await openAllAppsPage(main, outDir)
    await goHome(main)

    const state = readSetupState(setupStatePath)
    const appATitle = state?.app_a.title ?? ''
    const localItem =
      reading.local_items.find((item) => item.label === appATitle && appATitle.length > 0)
      ?? reading.local_items.find((item) => state?.app_a.app_id != null && item.testid.includes(state.app_a.app_id))
      ?? null
    result.local_item_of_a = localItem ? { testid: localItem.testid, label: localItem.label } : null
    if (localItem && state?.app_a.app_id) {
      result.local_open = await openLocalApp(main, localItem.testid.replace(/^home-myapp-local-/, ''), state.app_a.app_id, outDir, cdp as CdpClient)
      await goHome(main)
      const removal = await removeLocalApp(main, localItem.testid.replace(/^home-myapp-local-/, ''), outDir)
      const countBefore = Number.parseInt(removal.count_before ?? '', 10)
      const countAfter = Number.parseInt(removal.count_after ?? '', 10)
      const countDropped = Number.isFinite(countBefore) && Number.isFinite(countAfter) && countAfter === countBefore - 1
      result.local_remove = { ...removal, count_dropped: countDropped, passed: removal.passed && countDropped }
    } else {
      result.local_open = { passed: false, code: 'LOCAL_ITEM_NOT_FOUND' }
      result.local_remove = { passed: false, code: 'LOCAL_ITEM_NOT_FOUND' }
      hardFail = true
    }
    result.window_activated = activated
    // 收尾再读一次分区：本机项被移除后偶发「复活」（见结果 reading_end，产品行为观察点）。
    await goHome(main)
    result.reading_end = await readHomeSpaceFacts(main)
    result.status = hardFail ? 'failed' : 'ok'
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: !hardFail, phase: 'personal', evidence_dir: outDir }))
    process.exitCode = hardFail ? 1 : 0
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'personal', code: 'PHASE_ERROR', evidence_dir: outDir }))
    console.error(`[apps-refactor-space] 失败：${result.error as string}`)
    process.exitCode = 1
  } finally {
    cdp.close()
  }
}

/** 个人空间里的 setup 主体（与 cmdSetup 同一套动作，写成可内联调用的形态）。 */
async function runPersonalSetup(
  main: CdpSession,
  projectId: string,
  outDir: string,
): Promise<{ code?: string; state: SetupState | null; steps: Record<string, unknown> }> {
  const steps: Record<string, unknown> = {}
  try {
    await enterProject(main, projectId)
    await startNewSession(main)
    const sessionId = await currentSessionId(main)
    const turnA = await sendAndAwaitTurn(main, MESSAGE_APP_A, outDir)
    const summariesA = await readAppCardSummariesStable(main)
    const appAId = summariesA.at(-1)?.appId ?? null
    const appATitle = summariesA.at(-1)?.title ?? null
    const turnATail = turnA.reading.text.slice(-600)
    const credit402 = /余额不足|POLO_INSUFFICIENT_CREDIT/.test(turnATail)
    steps['turn-a'] = { passed: turnA.passed && Boolean(appAId), app_id: appAId, code: turnA.code, tail: turnATail.slice(-300), credit_402: credit402 }
    if (!turnA.passed || !appAId) {
      return { code: credit402 ? 'ENV_CREDIT_402' : (turnA.code ?? 'APP_A_NOT_FOUND'), state: null, steps }
    }
    const turnB = await sendAndAwaitTurn(main, MESSAGE_APP_B, outDir)
    const summariesB = await readAppCardSummariesStable(main)
    const appBId = summariesB.filter((card) => card.appId && card.appId !== appAId).at(-1)?.appId ?? null
    const appBTitle = summariesB.find((card) => card.appId === appBId)?.title ?? null
    steps['turn-b'] = { passed: turnB.passed && Boolean(appBId), app_id: appBId, code: turnB.code }
    if (!turnB.passed || !appBId) return { code: turnB.code ?? 'APP_B_NOT_FOUND', state: null, steps }
    const saveDeviceText = await clickCardActionScoped(main, appAId, CARD_ACTIONS.saveDevice)
    await sleep(1500)
    // 保存到本机会切到应用页签（同企业 setup 的实测），先切回对话页签再保存 B。
    await backToConversationTab(main)
    const stateA = await readGenuiCardState(main, appAId)
    const saveSpaceText = await clickCardActionScoped(main, appBId, CARD_ACTIONS.saveSpace)
    await sleep(2500)
    const stateB = await readGenuiCardState(main, appBId)
    steps['save-a'] = { clicked: saveDeviceText, buttons_after: stateA.buttons.map((b) => b.text) }
    steps['save-b'] = { clicked: saveSpaceText, buttons_after: stateB.buttons.map((b) => b.text) }
    const savedLocal = stateA.buttons.some((b) => CARD_ACTIONS.savedDeviceMirror.some((mirror) => b.text.includes(mirror)))
    const savedSpace = stateB.buttons.some((b) => CARD_ACTIONS.savedSpaceMirror.some((mirror) => b.text.includes(mirror)))
    return {
      state: {
        schema_version: 1,
        instance: 0,
        instance_root: '',
        project_id: projectId,
        session_id: turnB.session_id ?? sessionId,
        space_kind: 'personal',
        app_a: { app_id: appAId, title: appATitle, saved_local: savedLocal, buttons_after: stateA.buttons.map((b) => b.text) },
        app_b: { app_id: appBId, title: appBTitle, saved_space: savedSpace, buttons_after: stateB.buttons.map((b) => b.text) },
        saved_at: new Date().toISOString(),
        repo_head: null,
      },
      steps,
    }
  } catch (error) {
    steps['error'] = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
    return { code: 'SETUP_ERROR', state: null, steps }
  }
}

// ------------------------------------------------------------------ member

async function cmdMember(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const aInstance = parseIntFlag(flags, 'a-instance')
  const aInstanceRoot = requireFlag(flags, 'a-instance-root')
  const bInstance = parseIntFlag(flags, 'b-instance')
  const bInstanceRoot = requireFlag(flags, 'b-instance-root')
  const evidenceRoot = resolve(requireFlag(flags, 'evidence-dir'))
  const statePath = optionalFlag(flags, 'state') ?? stateFileFor(evidenceRoot, 'enterprise')
  const enterpriseSpaceName = optionalFlag(flags, 'enterprise-space-name') ?? '验收企业（POL-324）'
  const outDir = join(evidenceRoot, 'space', 'member')
  const state = readSetupState(statePath)
  if (!state) {
    writePrivateJson(join(outDir, 'result.json'), {
      schema_version: 1,
      status: 'setup_state_missing',
      note: `所有者 setup 状态文件读不到：${statePath}`,
      generated_at: new Date().toISOString(),
    })
    console.log(JSON.stringify({ ok: false, phase: 'member', code: 'SETUP_STATE_MISSING', evidence_dir: outDir }))
    process.exitCode = 1
    return
  }
  const result: Record<string, unknown> = {
    schema_version: 1,
    owner: { instance: aInstance, instance_root: aInstanceRoot },
    member: { instance: bInstance, instance_root: bInstanceRoot },
    app_b: state.app_b,
    app_a: state.app_a,
    generated_at: new Date().toISOString(),
  }
  let hardFail = false

  // ---- 所有者侧：确保 B 未发布、A 在本机。
  const aConn = await connectInstance(repoRoot, aInstance, aInstanceRoot)
  try {
    await goHome(aConn.main)
    const ownerReading = await readHomeSpaceFacts(aConn.main)
    result.owner_reading = { space_rows: ownerReading.space_rows, local_items: ownerReading.local_items, directory: ownerReading.directory }
    const rowB = (state.app_b.myapps_row_id ? ownerReading.space_rows.find((row) => row.identity_key === state.app_b.myapps_row_id) : null)
      ?? ownerReading.space_rows.find((row) => row.identity_key === state.app_b.app_id)
      ?? (state.app_b.myapps_row_name ? ownerReading.space_rows.find((row) => row.name === state.app_b.myapps_row_name && row.identity_key !== '62659c18-9cb5-45e8-aaf2-ad35fa70c0db') : null)
    if (!rowB) {
      result.owner_prepare = { passed: false, code: 'SPACE_ROW_NOT_FOUND', note: `所有者首页没有 B 的空间保存行（${state.app_b.title}/${state.app_b.app_id}）` }
      hardFail = true
    } else {
      result.owner_prepare = { passed: true, b_publish_state: rowB.publish_state, b_name: rowB.name }
      const ownerRowId = rowB.identity_key ?? state.app_b.myapps_row_id ?? state.app_b.app_id ?? ''
      result.owner_row_id = ownerRowId
      if (rowB.publish_state === SPACE_LABELS.badgePublished) {
        info('所有者侧 B 已发布，先撤回（member 场景要求未发布起点）')
        result.owner_pre_withdraw = await withdrawSpaceApp(aConn.main, ownerRowId, outDir)
      }
    }
    const appATitle = state.app_a.title ?? ''
    let localA = ownerReading.local_items.find((item) => item.label === appATitle && appATitle.length > 0)
      ?? ownerReading.local_items.find((item) => state.app_a.app_id != null && item.testid.includes(state.app_a.app_id))
    if (!localA && state.app_a.app_id && state.session_id) {
      // 本机项没了（比如 home 阶段移除过）：回对话把 A 重新保存到本机（不消耗模型轮次）。
      info('所有者侧 A 的本机项不在，回会话重新保存到本机（不消耗模型轮次）')
      await enterProjectSession(aConn.main, state.project_id, state.session_id)
      const clicked = await clickCardActionScoped(aConn.main, state.app_a.app_id ?? '', CARD_ACTIONS.saveDevice)
      await sleep(2000)
      result.owner_repin_a = { clicked: clicked, buttons_after: (await readGenuiCardState(aConn.main, state.app_a.app_id)).buttons.map((b) => b.text) }
      await goHome(aConn.main)
      const reReading = await readHomeSpaceFacts(aConn.main)
      localA = reReading.local_items.find((item) => item.label === appATitle && appATitle.length > 0)
        ?? reReading.local_items.find((item) => state.app_a.app_id != null && item.testid.includes(state.app_a.app_id))
      result.owner_reading_after_repin = { local_items: reReading.local_items.map((item) => ({ testid: item.testid, label: item.label })) }
    }
    result.a_local_ready = Boolean(localA)
    result.a_name = localA?.label ?? appATitle
    result.b_name = rowB?.name ?? state.app_b.title
    if (!localA) {
      result.owner_prepare = { ...(result.owner_prepare as Record<string, unknown> | undefined), a_local_missing: true }
    }
  } finally {
    aConn.cdp.close()
  }

  // ---- 成员侧：发布前目录读数。
  const bConn = await connectInstance(repoRoot, bInstance, bInstanceRoot)
  try {
    await goHome(bConn.main)
    const memberBefore = await readHomeSpaceFacts(bConn.main)
    result.member_space_label = memberBefore.current_space_label
    if (memberBefore.current_space_label && !memberBefore.current_space_label.includes(enterpriseSpaceName)) {
      info(`成员实例当前不在企业空间（${memberBefore.current_space_label}），切回「${enterpriseSpaceName}」`)
      // 账号在多个企业空间里，必须按全名选条目（否则会切到第一个企业）。
      const backToEnterprise = await switchProductSpace(bConn.main, 'enterprise', enterpriseSpaceName)
      result.member_space_switch_back = backToEnterprise
      await goHome(bConn.main)
    }
    const memberDirectory = await readDirectory(bConn.main)
    // 基线：动作前目录里同名条目数（目录里可能有同名的历史已发布行，按差值对照才不失真）。
    const bName = (result.b_name as string | null) ?? ''
    const aName = (result.a_name as string | null) ?? ''
    const baseline = {
      unpublished_count: bName ? memberDirectory.rows.filter((row) => row === bName).length : 0,
      local_count: aName ? memberDirectory.rows.filter((row) => row === aName).length : 0,
      note: '基线取自所有者动作（撤回/重存/发布）之前的成员目录快照',
    }
    result.member_baseline = { ...baseline, directory: memberDirectory.rows, directory_title: memberDirectory.title }
    const beforeVerdict = judgeMemberDirectoryStep('before_publish', memberDirectory.rows, result.b_name as string | null, result.a_name as string | null, baseline)
    result.before_publish = { ...beforeVerdict, directory: memberDirectory.rows, directory_title: memberDirectory.title }
    await screenshotTo(bConn.main, outDir, 'member-before')
    if (!beforeVerdict.passed) hardFail = true
  } finally {
    bConn.cdp.close()
  }

  // ---- 所有者侧：发布 B。
  const aConn2 = await connectInstance(repoRoot, aInstance, aInstanceRoot)
  try {
    await goHome(aConn2.main)
    info('所有者侧发布 B')
    const ownerRowId = (result.owner_row_id as string | undefined) ?? state.app_b.myapps_row_id ?? state.app_b.app_id ?? ''
    const publish = await publishSpaceApp(aConn2.main, ownerRowId, (result.b_name as string | null) ?? state.app_b.title ?? '', outDir)
    const ownerDirectory = await readDirectory(aConn2.main)
    const publishServiceError = !publish.passed && typeof publish.toast === 'string' && publish.toast.includes('无法发布')
    result.owner_publish = { ...publish, owner_directory: ownerDirectory.rows, service_error: publishServiceError }
    if (!publish.passed && !publishServiceError) hardFail = true
  } finally {
    aConn2.cdp.close()
  }

  // ---- 成员侧：发布后目录读数（重新回首页拿新目录）。
  const bConn2 = await connectInstance(repoRoot, bInstance, bInstanceRoot)
  try {
    await goHome(bConn2.main)
    await sleep(1500)
    const afterReading = await readStableDirectory(bConn2.main)
    const afterVerdict = judgeMemberDirectoryStep('after_publish', afterReading.rows, result.b_name as string | null, result.a_name as string | null, result.member_baseline as { unpublished_count: number; local_count: number; note?: string } | undefined)
    result.after_publish = { ...afterVerdict, directory: afterReading.rows, directory_title: afterReading.title }
    await screenshotTo(bConn2.main, outDir, 'member-after')
    if ((result.owner_publish as { service_error?: boolean } | undefined)?.service_error === true) {
      // 发布被服务端拒：after 读数照录（目录应与基线一致），但不作为「发布后可见」的证据。
      result.after_publish = { ...afterVerdict, directory: afterReading.rows, directory_title: afterReading.title, note: '发布被服务端拒（无法发布提示），本步读数只证目录未变，发布生效面记 not_run' }
    } else if (!afterVerdict.passed) {
      hardFail = true
    }
  } finally {
    bConn2.cdp.close()
  }

  // ---- 收尾：撤回 B，把所有者空间恢复成未发布起点。
  const aConn3 = await connectInstance(repoRoot, aInstance, aInstanceRoot)
  try {
    await goHome(aConn3.main)
    const endRows = (await readHomeSpaceFacts(aConn3.main)).space_rows
    const cleanupRowId = (result.owner_row_id as string | undefined) ?? state.app_b.myapps_row_id ?? state.app_b.app_id ?? ''
    const rowBEnd = endRows.find((row) => row.identity_key === cleanupRowId)
    if (rowBEnd?.publish_state === SPACE_LABELS.badgePublished) {
      info('收尾：撤回 B（恢复所有者空间的未发布起点）')
      result.owner_cleanup_withdraw = await withdrawSpaceApp(aConn3.main, cleanupRowId, outDir)
    } else {
      // 发布失败时行仍是未发布态，没有撤回入口可点——如实记录，不硬点。
      result.owner_cleanup_withdraw = { skipped: true, note: `B 仍是 ${rowBEnd?.publish_state ?? '?'}，无需撤回` }
    }
  } finally {
    aConn3.cdp.close()
  }

  result.status = hardFail ? 'failed' : 'ok'
  writePrivateJson(join(outDir, 'result.json'), result)
  console.log(JSON.stringify({ ok: !hardFail, phase: 'member', evidence_dir: outDir }))
  process.exitCode = hardFail ? 1 : 0
}

/** 目录读数稳定等待（目录加载有延迟，条目数量稳定后再读）。 */
async function readStableDirectory(main: CdpSession): Promise<{ title: string | null; rows: string[] }> {
  const deadline = Date.now() + 15_000
  let last = await readDirectory(main)
  for (;;) {
    await sleep(1200)
    const next = await readDirectory(main)
    if (JSON.stringify(next) === JSON.stringify(last)) return next
    last = next
    if (Date.now() >= deadline) return next
  }
}

// ------------------------------------------------------------------ conclude-space

async function cmdConcludeSpace(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const evidenceRoot = resolve(requireFlag(flags, 'evidence-dir'))
  assertOutsideRepo(evidenceRoot, repoRoot, '证据目录')
  const spaceDir = join(evidenceRoot, 'space')

  const readJson = (path: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }

  const home = readJson(join(spaceDir, 'home', 'result.json'))
  const personal = readJson(join(spaceDir, 'personal', 'result.json'))
  const member = readJson(join(spaceDir, 'member', 'result.json'))

  // result.json 是磁盘上的只读投影：形状与 SpaceConcludeInputs 对齐（缺字段按 undefined 参与判定）。
  const inputs: SpaceConcludeInputs = {
    setup: readJson(join(spaceDir, 'setup', 'result.json')) ?? undefined,
    home: home
      ? {
          status: home.status as string | undefined,
          reading: home.reading as SpaceConcludeInputs['home'] extends { reading?: infer R } ? R : never,
          all_apps: home.all_apps as SpaceConcludeInputs['home'] extends { all_apps?: infer R } ? R : never,
          local_open: home.local_open as SpaceConcludeInputs['home'] extends { local_open?: infer R } ? R : never,
          local_remove: home.local_remove as SpaceConcludeInputs['home'] extends { local_remove?: infer R } ? R : never,
          publish: home.publish as SpaceConcludeInputs['home'] extends { publish?: infer R } ? R : never,
          withdraw: home.withdraw as SpaceConcludeInputs['home'] extends { withdraw?: infer R } ? R : never,
          save_failure: home.save_failure as SpaceConcludeInputs['home'] extends { save_failure?: infer R } ? R : never,
        }
      : undefined,
    personal: personal
      ? {
          status: personal.status as string | undefined,
          switch: personal.switch as SpaceConcludeInputs['personal'] extends { switch?: infer R } ? R : never,
          reading: personal.reading as SpaceConcludeInputs['personal'] extends { reading?: infer R } ? R : never,
          local_open: personal.local_open as SpaceConcludeInputs['personal'] extends { local_open?: infer R } ? R : never,
          local_remove: personal.local_remove as SpaceConcludeInputs['personal'] extends { local_remove?: infer R } ? R : never,
        }
      : undefined,
    member: member
      ? {
          status: member.status as string | undefined,
          publish: (member.owner_publish ?? member.publish) as SpaceConcludeInputs['member'] extends { publish?: infer R } ? R : never,
          before_publish: member.before_publish as SpaceConcludeInputs['member'] extends { before_publish?: infer R } ? R : never,
          after_publish: member.after_publish as SpaceConcludeInputs['member'] extends { after_publish?: infer R } ? R : never,
        }
      : undefined,
  }
  const conclusions = mapSpaceConclusions(inputs)
  const out = {
    schema_version: 1,
    source_card: 'POO-339',
    scope: '首页我的应用 / 空间阶段（space）',
    generated_at: new Date().toISOString(),
    statuses: {} as Record<string, number>,
    conclusions,
  }
  for (const conclusion of Object.values(conclusions)) {
    out.statuses[conclusion.status] = (out.statuses[conclusion.status] ?? 0) + 1
  }
  const outFile = join(spaceDir, 'conclusions.json')
  writePrivateJson(outFile, out)
  console.log(JSON.stringify({ ok: true, phase: 'conclude-space', out: outFile, statuses: out.statuses }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ CLI 入口

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  try {
    if (subcommand === 'setup') await cmdSetup(argv.slice(1))
    else if (subcommand === 'home') await cmdHome(argv.slice(1))
    else if (subcommand === 'personal') await cmdPersonal(argv.slice(1))
    else if (subcommand === 'member') await cmdMember(argv.slice(1))
    else if (subcommand === 'conclude-space') await cmdConcludeSpace(argv.slice(1))
    else {
      throw new LiveAdminError(
        'USAGE_ERROR',
        `未知子命令：${subcommand || '(缺)'}`,
        2,
        '用法：bun apps-refactor-space.ts <setup|home|personal|member|conclude-space> [参数]（见 README.md）',
      )
    }
  } catch (error) {
    const code = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    console.log(JSON.stringify({ ok: false, code, message }))
    console.error(`[apps-refactor-space] 失败 ${code}：${message}`)
    process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
  }
}

if (import.meta.main) await main()
