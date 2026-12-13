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
//
// 判定纪律（2026-12-12 复核修复）：
// - 每个阶段结果先落 running 占位再干活，catch 兜底落 error；结果记录并接受绑定校验
//   （generated_at ≥ setup.saved_at、repo_head/session_id 与 setup 一致，H2）；
// - 行定位一律 id 优先、同名唯一兜底，同名多行记 SPACE_ROW_AMBIGUOUS → not_run 不点击（H3）；
// - 服务端 5xx/确定性拒绝记 not_run + env_blocked（环境受阻，附脱敏证据），不算产品 failed（H4）；
// - 模型/鉴权/管理服务故障的三类信号（聊天区类型化报错、会话日志合成/错误标记、diag.log
//   的 admin_request_failed）命中即 env_blocked（实测事实，collectEnvFailureEvidence）。

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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
  currentSessionId,
  enterProject,
  ensureDir,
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
  buildSpaceRowStep,
  classifySaveFailureText,
  clearPendingRestore,
  clickGenuiCardButton,
  clickGenuiCardButtonByTitle,
  collectEnvFailureEvidence,
  connectInstance,
  enterProjectSession,
  genuiIndexPath,
  goHome,
  indexHtmlPresent,
  installRestoreSignalHandlers,
  judgeDirectoryContainsByDelta,
  judgeMemberPhaseVerdicts,
  judgePhaseBinding,
  localItemTestId,
  mapSpaceConclusions,
  moveIndexHtmlAway,
  openAllAppsPage,
  openExistingSession,
  openLocalApp,
  publishSpaceApp,
  readChatAreaText,
  readComposerGate,
  readDirectoryStable,
  readGenuiCardState,
  readGenuiCardStateByTitle,
  readHomeSpaceFacts,
  readDirectory,
  removeLocalApp,
  resolveByIdOrUniqueName,
  restoreFromPending,
  restoreIndexHtml,
  scanDiagFailures,
  switchProductSpace,
  waitForCardInlineError,
  withdrawSpaceApp,
  isSafeIdToken,
  type DirectoryDeltaVerdict,
  type EnvFailureEvidence,
  type MyAppsReading,
  type RowResolution,
  type SpaceConcludeInputs,
  type SpaceRowActionReading,
  type SpaceRowStepResult,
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
export function resolveEvidenceDir(raw: string, repoRoot: string, subcommand: string): string {
  const resolved = resolve(raw)
  assertOutsideRepo(resolved, repoRoot, '证据目录')
  return join(resolved, 'space', subcommand)
}

/** 写阶段结果（M9）：先建目录再落盘——writePrivateJson 不建目录，ENOENT 会变成 INTERNAL_ERROR。 */
export function writeResultJson(file: string, value: unknown): void {
  ensureDir(dirname(file))
  writePrivateJson(file, value)
}

/**
 * 落盘那一刻刷新 generated_at（N3）：personal 的 setup 在阶段中途才写 state.saved_at，
 * 阶段开头取的 generated_at 会比 saved_at 早——绑定校验会误判「旧文件」。所有阶段结果
 * 一律在写盘前打上当下时间。纯函数，便于和时间关系单测组合。
 */
export function stampGeneratedAt<T extends { generated_at?: string }>(result: T): T {
  return { ...result, generated_at: new Date().toISOString() }
}

function writePhaseResult(file: string, result: Record<string, unknown>): void {
  writeResultJson(file, stampGeneratedAt(result))
}

/**
 * 本机项 id → 首页行 testid（N1 的接线出口）：state 记录的是本机项 id
 * （`gen-ui-app-<appId>`），DOM testid 是 `home-myapp-local-<id>`——三处定位统一走这里。
 */
export function expectedLocalTestIdOf(appA: { app_id?: string | null; local_item_id?: string | null } | null | undefined): string | null {
  const itemId = appA?.local_item_id ?? (appA?.app_id ? localItemIdOf(appA.app_id) : null)
  return itemId ? localItemTestId(itemId) : null
}

/** 应用卡片保存动作的新旧文案（本构建应是新文案；旧文案兜底让判定不至于哑掉）。 */
const CARD_ACTIONS = {
  saveDevice: ['保存到本机', '固定到标签页'],
  saveSpace: ['保存到空间', '保存到我的应用'],
  savedDeviceMirror: ['取消保存到本机', '取消固定'],
  savedSpaceMirror: ['已保存到空间'],
} as const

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
  app_a: { app_id: string | null; title: string | null; saved_local: boolean; buttons_after: string[]; local_item_id?: string | null; local_item_label?: string | null }
  app_b: { app_id: string | null; title: string | null; saved_space: boolean; buttons_after: string[]; myapps_row_id?: string | null; myapps_row_name?: string | null }
  /** 生成任何应用之前的成员目录快照（企业空间目录共享；N2 泄漏断言的对照基线）。 */
  directory_baseline?: string[] | null
  saved_at: string
  repo_head: string | null
}

function stateFileFor(evidenceRoot: string, spaceKind: 'enterprise' | 'personal'): string {
  return spaceKind === 'enterprise'
    ? join(evidenceRoot, 'space', 'setup', 'state.json')
    : join(evidenceRoot, 'space', 'personal', 'state.json')
}

/**
 * 读 setup 状态（L1）：两个应用的 appId 与所有记录的 id（本机项 id、myapps 行 id）都必须是
 * 安全记号（产品 genui-app-data 的路径捕获组同模式）——含 `..` 的 id 会让后续文件定位与
 * 选择器越出应用目录，宁可当状态坏掉重新生成。
 */
function readSetupState(path: string): SetupState | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as SetupState
    if (parsed?.schema_version !== 1 || !parsed.app_a?.app_id || !parsed.app_b?.app_id) return null
    const ids = [
      parsed.app_a.app_id,
      parsed.app_b.app_id,
      parsed.app_a.local_item_id,
      parsed.app_b.myapps_row_id,
    ]
    for (const id of ids) {
      if (id !== null && id !== undefined && !isSafeIdToken(id)) return null
    }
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
  envCtx?: { instanceDir: string },
): Promise<{ passed: boolean; code?: string; reading: ThreadReading; session_id: string | null; env?: EnvFailureEvidence }> {
  const startedAt = new Date().toISOString()
  await typeComposer(main, message)
  await screenshotTo(main, stepDir, 'typed')
  await sendMessage(main)
  const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
  await screenshotTo(main, stepDir, 'turn-end')
  // N15：判定用的文字读聊天区（[data-focus-zone="chat"] 的滚动区）——B 的 readThread.text
  // 读的是文档第一个滚动区，实测那是左侧栏会话列表，判轮次失败/402 都会看错位置。
  const chat = await readChatAreaText(main)
  const judgeReading: ThreadReading = chat.read_ok && chat.text ? { ...turn.reading, text: chat.text } : turn.reading
  const failed = turnFailed(judgeReading, { sawRunning: turn.sawRunning })
  const sessionId = await currentSessionId(main)
  // 轮次失败时收集环境受阻证据（聊天区类型化报错 + 会话日志 + diag.log，实测三类信号）。
  let env: EnvFailureEvidence | undefined
  if (failed && envCtx) {
    env = await collectEnvFailureEvidence({ instanceDir: envCtx.instanceDir, sessionId, sinceIso: startedAt, chat })
    if (env.env_blocked) info(`轮次失败但命中环境受阻信号：${env.signals.join('、')}`)
  }
  return {
    passed: !turn.timedOut && !failed,
    code: turn.timedOut ? 'TURN_TIMEOUT' : failed ? 'TURN_FAILED' : undefined,
    reading: judgeReading,
    session_id: sessionId,
    env,
  }
}

// ------------------------------------------------------------------ setup

// N2：生成消息带本轮唯一后缀（从时间派生 4 位 base36；仍是一次真实生成请求）。
// 唯一名让成员目录的泄漏断言可判（历史同名行不再让差值对照失真）；模型若没把后缀写进
// 标题，setup 落盘的是首页实际读到的名字，唯一名前提被破坏时成员阶段如实记 not_run。
const runTag4 = (): string => Date.now().toString(36).slice(-4)
const messageAppA = (tag: string): string => `做一个加法计算器应用，应用名取「加法计算器 · ${tag}」：两个输入框，输入数字后显示两数之和`
const messageAppB = (tag: string): string => `再做第二个应用：BMI 计算器，应用名取「BMI 计算器 · ${tag}」，输入身高体重后显示 BMI`

/** 本机项 id 的产品规则（GenUiAppPinBridge：id = gen-ui-app-<appId>，2026-12-12 源码核对）。 */
const localItemIdOf = (appId: string): string => `gen-ui-app-${appId}`

/**
 * setup 保存动作之后回首页读一次「我的应用」，把本轮 B 的发布行（myapps 行）id、名字与
 * A 的本机项 label 记进状态（H3/N5）：后续阶段一律按 id 定位行；A 的实际名字（首页本机项
 * label）作为卡片按钮圈定的第二道排除约束（卡片标题常是空串）。标题空/没命中时只有
 * 「恰好 1 行」才认领，同名多行记 ambiguous，绝不猜。
 */
async function collectSpaceRowFactsAfterSave(
  main: CdpSession,
  appBTitleHint: string,
  appALocalTestId: string | null,
): Promise<{ row_id: string | null; row_name: string | null; ambiguous: boolean; a_label: string | null; rows_seen: Array<{ identity_key: string | null; name: string }>; note?: string }> {
  const facts: { row_id: string | null; row_name: string | null; ambiguous: boolean; a_label: string | null; rows_seen: Array<{ identity_key: string | null; name: string }>; note?: string } = {
    row_id: null, row_name: null, ambiguous: false, a_label: null, rows_seen: [],
  }
  try {
    await goHome(main)
    const homeFacts = await readHomeSpaceFacts(main)
    facts.rows_seen = homeFacts.space_rows.map((row) => ({ identity_key: row.identity_key, name: row.name }))
    // A 的本机项 label（N5：卡片按钮排除的第二道约束）。
    if (appALocalTestId) {
      const aResolution = resolveByIdOrUniqueName(homeFacts.local_items, appALocalTestId, null, (item) => item.testid, (item) => item.label)
      facts.a_label = aResolution.row?.label ?? null
    }
    const resolution = resolveByIdOrUniqueName(
      homeFacts.space_rows,
      null,
      appBTitleHint || null,
      (row) => row.identity_key,
      (row) => row.name,
    )
    if (resolution.row) {
      facts.row_id = resolution.row.identity_key
      facts.row_name = resolution.row.name
      facts.note = resolution.matched_by === 'unique_name' ? `按标题「${appBTitleHint}」唯一匹配` : undefined
    } else if (resolution.ambiguous) {
      facts.ambiguous = true
      facts.note = `标题「${appBTitleHint}」命中 ${resolution.same_name_count} 行（历史同名行）：不猜，记 ambiguous，后续按 SPACE_ROW_AMBIGUOUS 处理`
    } else if (homeFacts.space_rows.length === 1) {
      const single = homeFacts.space_rows[0]
      if (single) {
        facts.row_id = single.identity_key
        facts.row_name = single.name
        facts.note = '卡片标题为空/未命中，但「我的应用」恰好 1 行空间保存行，认领该行'
      }
    } else {
      facts.note = `没定位到 B 的发布行（标题空/未命中，共 ${homeFacts.space_rows.length} 行）；后续阶段按 not_run 处理`
    }
  } catch (error) {
    facts.note = `保存后回首页读行失败：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 160)}`
  }
  return facts
}

/**
 * 生成任何应用之前读一次目录快照（N2）：企业空间目录对所有成员共享，这就是成员阶段
 * 泄漏断言的「本轮开始前」基线。读失败返回 null（成员阶段据此记 not_run，绝不拿空数组
 * 冒充「目录本来就空」）。
 */
async function readDirectoryBaselineBeforeSetup(main: CdpSession): Promise<{ rows: string[] | null; read_ok: boolean; note?: string }> {
  try {
    await goHome(main)
    const baseline = await readDirectoryStable(main)
    if (!baseline.read_ok) {
      return { rows: null, read_ok: false, note: '目录分区没读到（标题不在），基线记 null——成员阶段将按 BASELINE_UNAVAILABLE 处理' }
    }
    return { rows: baseline.rows, read_ok: true }
  } catch (error) {
    return { rows: null, read_ok: false, note: `目录基线读取失败：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 160)}` }
  }
}

/** --reuse 前核实状态还配得上本轮（L4）：repo_head 一致、A/B 的应用文件还在。 */
export async function validateReuseState(state: SetupState, repoRoot: string, instance: number, instanceRoot: string): Promise<string[]> {
  const problems: string[] = []
  let pointer: ReturnType<typeof readSessionPointer>
  try {
    pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  } catch (error) {
    return [`实例指针读不到：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}`]
  }
  if (state.repo_head && pointer.session.head && state.repo_head !== pointer.session.head) {
    problems.push(`repo_head 不一致（状态=${state.repo_head}，实例=${pointer.session.head}）：构建换过，不复用`)
  }
  if (state.session_id) {
    const found = await findSessionFiles(pointer.instanceDir, state.session_id)
    for (const app of [state.app_a, state.app_b]) {
      const indexPath = genuiIndexPath(found.session_dir, app.app_id ?? '')
      if (!indexPath || !indexHtmlPresent(indexPath)) {
        problems.push(`应用 ${app.app_id ?? '?'} 的 index.html 不在预期位置（${indexPath ?? '会话目录没找到'}）：应用可能已删，不复用`)
      }
    }
  }
  return problems
}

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
      const problems = await validateReuseState(state, repoRoot, instance, instanceRoot)
      if (problems.length === 0) {
        // R9：--reuse 时旧 state 的目录基线可能过期（本轮开始前后发布过别的应用）——
        // 重新读一次目录基线刷新 state；读不到就把基线置 null（成员阶段将按
        // BASELINE_UNAVAILABLE 记 not_run，不拿过期基线做泄漏断言）。
        let baselineNote: string | undefined
        try {
          const { cdp: reuseConn, main: reuseMain } = await connectInstance(repoRoot, instance, instanceRoot)
          try {
            const refreshed = await readDirectoryBaselineBeforeSetup(reuseMain)
            if (refreshed.read_ok && refreshed.rows !== null) {
              state.directory_baseline = refreshed.rows
              writeResultJson(statePath, state)
              info(`--reuse：目录基线已刷新（${refreshed.rows.length} 行）`)
            } else {
              state.directory_baseline = null
              writeResultJson(statePath, state)
              baselineNote = `目录基线刷新失败（${refreshed.note ?? '读不到'}），置 null——成员阶段将按 BASELINE_UNAVAILABLE 记 not_run`
              info(`--reuse：${baselineNote}`)
            }
          } finally {
            reuseConn.close()
          }
        } catch (error) {
          baselineNote = `目录基线刷新失败（${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}），保留原基线并在成员阶段与发布前读数对照`
          info(`--reuse：${baselineNote}`)
        }
        writePhaseResult(join(outDir, 'result.json'), {
          schema_version: 1,
          status: 'reused',
          reuse_validated: true,
          reused_from: statePath,
          session_id: state.session_id,
          app_a: state.app_a,
          app_b: state.app_b,
          directory_baseline: state.directory_baseline,
          baseline_note: baselineNote,
        })
        console.log(JSON.stringify({ ok: true, phase: 'setup', reused: true, reuse_validated: true, session_id: state.session_id, app_a: state.app_a.app_id, app_b: state.app_b.app_id, evidence_dir: outDir }))
        process.exitCode = 0
        return
      }
      info(`--reuse 校验不过（${problems.join('；')}），照常重新生成`)
    } else {
      info(`--reuse 给了但状态文件不可用（${statePath}），照常重新生成`)
    }
  }

  const steps: Record<string, { name: string; passed: boolean; code?: string; [key: string]: unknown }> = {}
  let state: SetupState | null = null
  let cdp: CdpClient | null = null
  try {
    const { cdp: conn, main } = await connectInstance(repoRoot, instance, instanceRoot)
    cdp = conn
    // N2：生成任何应用之前先记成员目录基线（企业空间目录共享，即成员侧的「本轮开始前」）。
    info('生成应用前先读目录基线（成员阶段泄漏断言的对照）')
    const baseline = await readDirectoryBaselineBeforeSetup(main)
    const directoryBaseline = baseline.rows
    info(`生成应用前先读目录基线（N2）：${directoryBaseline === null ? `读失败（成员阶段将按 BASELINE_UNAVAILABLE 处理）${baseline.note ? `：${baseline.note}` : ''}` : `[${directoryBaseline.join('、') || '空'}]`}`)
    info(`进入项目 ${projectId}`)
    await enterProject(main, projectId)
    await screenshotTo(main, outDir, 'project-entered')
    await startNewSession(main)
    const sessionId = await currentSessionId(main)
    const runTag = runTag4()
    info(`新会话 ${sessionId ?? '?'}（本轮唯一后缀 ${runTag}）：第一轮要应用 A（加法计算器）`)
    const turnA = await sendAndAwaitTurn(main, messageAppA(runTag), outDir, { instanceDir: pointer.instanceDir })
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
      env_signals: turnA.env?.signals,
    }
    await screenshotTo(main, outDir, 'app-a-card')
    if (!turnA.passed || !appAId) {
      steps['turn-a'].turn_tail = turnA.reading.text.slice(-800)
      const envBlocked = turnA.env?.env_blocked === true
      writePhaseResult(join(outDir, 'result.json'), {
        schema_version: 1,
        status: envBlocked ? 'env_blocked' : 'TURN_FAILED',
        env_blocked: envBlocked || undefined,
        env_signals: turnA.env?.signals,
        env_evidence: turnA.env?.evidence,
        code: steps['turn-a'].code ?? 'TURN_FAILED',
        steps,
        note: envBlocked
          ? '真实模型轮次失败且命中环境受阻信号（模型/鉴权/管理服务故障，实测三类信号）：记 env_blocked，不算产品失败'
          : '真实模型轮次没有正常产出（服务错误/超时按环境处理），停止后续步骤',
        generated_at: new Date().toISOString(),
      })
      console.log(JSON.stringify({ ok: false, phase: 'setup', code: steps['turn-a'].code ?? 'TURN_FAILED', env_blocked: envBlocked || undefined, evidence_dir: outDir }))
      process.exitCode = 1
      return
    }

    info('第二轮要应用 B（BMI 计算器）')
    const turnB = await sendAndAwaitTurn(main, messageAppB(runTag), outDir, { instanceDir: pointer.instanceDir })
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
      env_signals: turnB.env?.signals,
    }
    await screenshotTo(main, outDir, 'app-b-card')
    if (!turnB.passed || !appBId || appBId === appAId) {
      const envBlocked = turnB.env?.env_blocked === true
      writePhaseResult(join(outDir, 'result.json'), {
        schema_version: 1,
        status: envBlocked ? 'env_blocked' : 'TURN_FAILED',
        env_blocked: envBlocked || undefined,
        env_signals: turnB.env?.signals,
        env_evidence: turnB.env?.evidence,
        code: steps['turn-b'].code ?? 'TURN_FAILED',
        steps,
        note: envBlocked ? '应用 B 轮次失败且命中环境受阻信号：记 env_blocked' : '应用 B 没有独立生成，停止后续步骤',
        generated_at: new Date().toISOString(),
      })
      console.log(JSON.stringify({ ok: false, phase: 'setup', code: steps['turn-b'].code ?? 'TURN_FAILED', env_blocked: envBlocked || undefined, evidence_dir: outDir }))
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

    // 保存成功后回首页一次：把本轮 B 的发布行 id、A 的本机项 label 记进状态（H3/N5）。
    info('回首页读本轮 B 的发布行 id 与 A 的本机项名（后续阶段 id 优先定位）')
    const rowFacts = await collectSpaceRowFactsAfterSave(main, appBTitle ?? '', localItemTestId(localItemIdOf(appAId)))
    steps['row-facts'] = { name: 'row-facts', passed: rowFacts.row_id !== null || rowFacts.rows_seen.length === 0, row_id: rowFacts.row_id, row_name: rowFacts.row_name, ambiguous: rowFacts.ambiguous, a_label: rowFacts.a_label, rows_seen: rowFacts.rows_seen, note: rowFacts.note }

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
        local_item_id: localItemIdOf(appAId),
        local_item_label: rowFacts.a_label,
      },
      app_b: {
        app_id: appBId,
        title: appBTitle,
        saved_space: steps['save-b'].passed,
        buttons_after: stateB.buttons.map((b) => b.text),
        myapps_row_id: rowFacts.row_id,
        myapps_row_name: rowFacts.row_name ?? appBTitle ?? null,
      },
      directory_baseline: directoryBaseline,
      saved_at: new Date().toISOString(),
      repo_head: pointer.session.head,
    }
    const allOk = Object.values(steps).every((step) => step.passed)
    writeResultJson(statePath, state)
    writePhaseResult(join(outDir, 'result.json'), { schema_version: 1, status: allOk ? 'ok' : 'partial', steps, state, run_tag: runTag, directory_baseline: directoryBaseline })
    console.log(JSON.stringify({
      ok: allOk,
      phase: 'setup',
      session_id: state.session_id,
      app_a: appAId,
      app_b: appBId,
      myapps_row_id: rowFacts.row_id,
      failed_steps: Object.values(steps).filter((step) => !step.passed).map((step) => ({ name: step.name, code: step.code ?? null })),
      evidence_dir: outDir,
    }))
    process.exitCode = allOk ? 0 : 1
  } catch (error) {
    writePhaseResult(join(outDir, 'result.json'), {
      schema_version: 1,
      status: 'error',
      code: 'PHASE_ERROR',
      error: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400),
      steps,
      generated_at: new Date().toISOString(),
    })
    console.log(JSON.stringify({ ok: false, phase: 'setup', code: 'PHASE_ERROR', evidence_dir: outDir }))
    console.error(`[apps-refactor-space] 失败：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)}`)
    process.exitCode = 1
  } finally {
    cdp?.close()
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
  const evidenceRoot = resolve(requireFlag(flags, 'evidence-dir'))
  assertOutsideRepo(evidenceRoot, repoRoot, '证据目录')
  return {
    instance: parseIntFlag(flags, 'instance'),
    instanceRoot: requireFlag(flags, 'instance-root'),
    evidenceRoot,
    statePath: optionalFlag(flags, 'state') ?? stateFileFor(evidenceRoot, spaceKind),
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
    writePhaseResult(join(outDir, 'result.json'), {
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
  const diagPath = join(pointer.instanceDir, 'config', 'logs', 'diag.log')
  const result: Record<string, unknown> = {
    schema_version: 1,
    space_kind: args.spaceKind,
    project_id: state.project_id,
    session_id: state.session_id,
    repo_head: pointer.session.head,
    setup_saved_at: state.saved_at,
    generated_at: new Date().toISOString(),
    window_activated: null as boolean | null,
  }
  let hardFail = false
  // H2：先落 running 占位——旧轮次/旧构建的 result.json 不会被误当成结果；异常中断也有档。
  writePhaseResult(join(outDir, 'result.json'), { ...result, status: 'running', note: '阶段进行中（占位，结束时覆盖）' })
  let cdp: CdpClient | null = null
  try {
    const { cdp: conn, main, activated } = await connectInstance(repoRoot, args.instance, args.instanceRoot)
    cdp = conn
    result.window_activated = activated
    info('回首页读分区')
    await goHome(main)
    const reading = await readHomeSpaceFacts(main)
    await screenshotTo(main, outDir, 'home')
    result.reading = reading
    result.forbidden_scan = reading.forbidden_scan
    result.forbidden_word_matches = reading.forbidden_word_matches
    result.directory = reading.directory

    // APPNAME-03：全部空间应用入口与页面标题（入口缺失如实记录）。
    info('读「全部空间应用」入口')
    result.all_apps = await openAllAppsPage(main, outDir)
    await goHome(main)
    result.reading_after_all_apps = await readDirectory(main)

    // 定位 A 的本机项（H3/N1/N11）：id 优先（testid 统一走 expectedLocalTestIdOf），
    // 仅当 state 没记录 id 时才允许同名唯一兜底；id 有记录但没命中 → not_run 不点击。
    const appATitle = state.app_a.title ?? ''
    const expectedLocalTestId = expectedLocalTestIdOf(state.app_a)
    const localResolution = resolveByIdOrUniqueName(
      reading.local_items,
      expectedLocalTestId,
      appATitle || null,
      (item) => item.testid,
      (item) => item.label,
    )
    const localItem = localResolution.row
    result.local_item_of_a = localItem
      ? { testid: localItem.testid, label: localItem.label, matched_by: localResolution.matched_by }
      : { testid: null, label: null, matched_by: null, ambiguous: localResolution.ambiguous, id_missed: localResolution.id_missed, same_name_count: localResolution.same_name_count, expected_testid: expectedLocalTestId }

    // APPNAME-05 前半：本机打开与移除（共用同一定位；歧义与 id 未命中都不点击）。
    if (localResolution.ambiguous) {
      result.local_open = { passed: false, not_run: true, code: 'LOCAL_ITEM_AMBIGUOUS', note: `「我的应用」里 A 同名 ${localResolution.same_name_count} 行：不猜行，不点击（H3）` }
      result.local_remove = { passed: false, not_run: true, code: 'LOCAL_ITEM_AMBIGUOUS', note: '本机项有歧义，移除不执行' }
    } else if (localResolution.id_missed) {
      // N11：id 有记录但没命中——不按名字点另一行。
      result.local_open = { passed: false, not_run: true, code: 'LOCAL_ITEM_ID_MISSED', note: `本轮记录的本机项 id 没命中（期望 testid=${expectedLocalTestId}）：不按名字点另一行（N11）` }
      result.local_remove = { passed: false, not_run: true, code: 'LOCAL_ITEM_ID_MISSED', note: 'id 未命中，移除不执行' }
    } else if (localItem && state.app_a.app_id) {
      const itemId = localItem.testid.replace(/^home-myapp-local-/, '')
      info(`本机打开 ${localItem.label}（${localItem.testid}）`)
      const localOpen = await openLocalApp(main, itemId, state.app_a.app_id, outDir, cdp as CdpClient)
      result.local_open = localOpen
      if (!localOpen.passed) info(`本机打开证据：${localOpen.observed ?? localOpen.code ?? '无'}`)
      await goHome(main)
      info(`本机移除 ${localItem.label}`)
      const removal = await removeLocalApp(main, itemId, outDir, { label: localItem.label })
      const countBefore = Number.parseInt(removal.count_before ?? '', 10)
      const countAfter = Number.parseInt(removal.count_after ?? '', 10)
      const countDropped = Number.isFinite(countBefore) && Number.isFinite(countAfter) && countAfter === countBefore - 1
      result.local_remove = { ...removal, count_dropped: countDropped, passed: removal.passed && countDropped }
      if (removal.confirm_title_mismatch) info(`出现非「移除」类确认框（标题=${removal.confirm_title ?? '?'}），没点——如实留档`)
      if (!(removal.passed && countDropped)) hardFail = true
    } else {
      result.local_open = { passed: false, code: 'LOCAL_ITEM_NOT_FOUND', note: `「我的应用」里没有 A（${appATitle || state.app_a.app_id}）的本机项` }
      result.local_remove = { passed: false, code: 'LOCAL_ITEM_NOT_FOUND', note: '本机项不在，移除不执行' }
      hardFail = true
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
      // 首页行操作按 myapps 行 id（data-identity-key）键入（H3/N11：id 优先；
      // id 有记录但没命中 → not_run，只有 state 没记录 id 时才允许同名唯一兜底）。
      // 列表在本机移除等动作后会重载，行读数要等稳定再匹配（否则误判 SPACE_ROW_NOT_FOUND）。
      const appBName = state.app_b.myapps_row_name ?? state.app_b.title ?? ''
      let rowsNow = (await readHomeSpaceFacts(main)).space_rows
      for (let i = 0; i < 4; i++) {
        await sleep(1500)
        const next = (await readHomeSpaceFacts(main)).space_rows
        if (JSON.stringify(next) === JSON.stringify(rowsNow)) break
        rowsNow = next
      }
      const rowResolution = resolveByIdOrUniqueName(
        rowsNow,
        state.app_b.myapps_row_id ?? null,
        appBName || null,
        (row) => row.identity_key,
        (row) => row.name,
      )
      const rowB = rowResolution.row
      const rowBId = rowB?.identity_key ?? null
      if (!rowB || !rowBId) {
        if (rowResolution.ambiguous) {
          // H3：同名行数 ≠ 1 且无 id 可依 → SPACE_ROW_AMBIGUOUS → not_run，不点击。
          result.publish = { passed: false, not_run: true, code: 'SPACE_ROW_AMBIGUOUS', note: `「我的应用」里「${appBName}」同名 ${rowResolution.same_name_count} 行且无 id 可依：不猜行，不点击` }
          result.withdraw = { passed: false, not_run: true, code: 'SPACE_ROW_AMBIGUOUS', note: '行有歧义，撤回不执行' }
        } else if (rowResolution.id_missed) {
          // N11：本轮记录的行 id 没命中——不按名字点另一行。
          result.publish = { passed: false, not_run: true, code: 'SPACE_ROW_ID_MISSED', note: `本轮记录的行 id（${state.app_b.myapps_row_id}）没命中：不按名字点另一行（N11）` }
          result.withdraw = { passed: false, not_run: true, code: 'SPACE_ROW_ID_MISSED', note: 'id 未命中，撤回不执行' }
        } else {
          result.publish = { passed: false, code: 'SPACE_ROW_NOT_FOUND', note: `「我的应用」里没有 B（${appBName}/${state.app_b.myapps_row_id ?? state.app_b.app_id}）的空间保存行` }
          result.withdraw = { passed: false, not_run: true, code: 'SPACE_ROW_NOT_FOUND', note: '行不在，撤回不执行' }
          hardFail = true
        }
      } else {
        result.publish_row = { identity_key: rowBId, name: rowB.name, publish_state: rowB.publish_state, matched_by: rowResolution.matched_by }
        const publishedName = appBName || rowB.name
        // 已发布就先撤回回到起点。
        if (rowB.publish_state === SPACE_LABELS.badgePublished) {
          info('B 已是发布态，先撤回回到起点')
          const preStartedAt = new Date().toISOString()
          let preAction: SpaceRowActionReading = { passed: false, toast: null, badge_after: null }
          let preError: string | null = null
          try {
            preAction = await withdrawSpaceApp(main, rowBId, outDir)
          } catch (error) {
            preError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200)
          }
          result.pre_withdraw = buildSpaceRowStep('withdraw', preAction, { status: 'not_run', passed: false, observed: '回到起点的撤回，不参与判定对照', code: 'PRE_WITHDRAW' }, { diag_hits: scanDiagFailures(diagPath, preStartedAt, new Date().toISOString(), /my-apps/).hits, step_error: preError }, { deltaWaived: true })
          await sleep(1000)
        }
        // N7a：基线在「先撤回」之后重取——撤回本身会改目录，基线必须是本轮发布动作前的目录
        //（读失败基线为 null → delta not_run，不判 failed）。
        const baselineDir = await readDirectoryStable(main)
        const baselineCount = baselineDir.read_ok && publishedName ? baselineDir.rows.filter((row) => row === publishedName).length : null
        result.directory_baseline = { ...baselineDir, baseline_count: baselineCount, note: '本轮发布动作前的稳定快照（先撤回之后重取）；差值对照' }
        info('发布 B')
        const publishStartedAt = new Date().toISOString()
        let publishAction: SpaceRowActionReading = { passed: false, toast: null, badge_after: null }
        let publishError: string | null = null
        try {
          publishAction = await publishSpaceApp(main, rowBId, publishedName, outDir)
        } catch (error) {
          publishError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200)
        }
        const publishEndedAt = new Date().toISOString()
        const directoryAfterPublish = await readDirectoryStable(main)
        const publishDelta: DirectoryDeltaVerdict = publishError
          ? { status: 'not_run', passed: false, observed: `发布步抛错，目录对照没跑：${publishError}`, code: 'STEP_ERROR' }
          : judgeDirectoryContainsByDelta('after_publish', directoryAfterPublish.rows, publishedName || null, baselineCount, directoryAfterPublish.read_ok)
        result.directory_after_publish = { ...directoryAfterPublish, delta: publishDelta.observed, delta_status: publishDelta.status, delta_code: publishDelta.code }
        // N6/N7：环境证据只认带状态的（diag status≥500 或白名单 errorCode；超时类抛错也算），
        // toast「无法发布」仅旁证；delta 的 not_run 传导到步级。
        const publishStep = buildSpaceRowStep('publish', publishAction, publishDelta, {
          diag_hits: scanDiagFailures(diagPath, publishStartedAt, publishEndedAt, /my-apps/).hits,
          step_error: publishError,
        })
        result.publish = { ...publishStep, directory: directoryAfterPublish.rows, delta: { status: publishDelta.status, observed: publishDelta.observed, code: publishDelta.code } }
        if (!publishStep.passed && !publishStep.not_run) hardFail = true
        if (!publishStep.passed) {
          result.withdraw = { passed: false, not_run: true, code: 'PUBLISH_FAILED_WITHDRAW_SKIPPED', note: `发布没成功（提示=${publishStep.toast ?? '?'}；${publishStep.not_run ? (publishStep.env_blocked ? '环境受阻' : '证据不足（delta not_run）') : '产品失败'}），撤回入口只在已发布行上出现，撤回步跳过` }
        } else {
          await goHome(main)
          info('撤回 B')
          const withdrawStartedAt = new Date().toISOString()
          let withdrawAction: SpaceRowActionReading = { passed: false, toast: null, badge_after: null }
          let withdrawError: string | null = null
          try {
            withdrawAction = await withdrawSpaceApp(main, rowBId, outDir)
          } catch (error) {
            withdrawError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200)
          }
          const withdrawEndedAt = new Date().toISOString()
          const directoryAfterWithdraw = await readDirectoryStable(main)
          const withdrawDelta: DirectoryDeltaVerdict = withdrawError
            ? { status: 'not_run', passed: false, observed: `撤回步抛错，目录对照没跑：${withdrawError}`, code: 'STEP_ERROR' }
            : judgeDirectoryContainsByDelta('after_withdraw', directoryAfterWithdraw.rows, publishedName || null, baselineCount, directoryAfterWithdraw.read_ok)
          result.directory_after_withdraw = { ...directoryAfterWithdraw, delta: withdrawDelta.observed, delta_status: withdrawDelta.status, delta_code: withdrawDelta.code }
          // N6：撤回侧同样只认带状态的环境证据（TIMEOUT 类抛错 / diag 白名单含 401 类）。
          const withdrawStep = buildSpaceRowStep('withdraw', withdrawAction, withdrawDelta, {
            diag_hits: scanDiagFailures(diagPath, withdrawStartedAt, withdrawEndedAt, /my-apps/).hits,
            step_error: withdrawError,
          })
          result.withdraw = { ...withdrawStep, directory: directoryAfterWithdraw.rows, delta: { status: withdrawDelta.status, observed: withdrawDelta.observed, code: withdrawDelta.code } }
          if (!withdrawStep.passed && !withdrawStep.not_run) hardFail = true
        }
      }
    }

    // APPNAME-08：把 B 的应用文件挪走，回对话点「保存到空间」，取失败文案，还原文件。
    if (opts.withSaveFailureProbe && state.app_b.app_id && state.session_id) {
      const failureProbe = await runSaveFailureProbe(main, cdp as CdpClient, repoRoot, pointer.instanceDir, state, outDir)
      result.save_failure = failureProbe
      if (failureProbe.status === 'ok' && failureProbe.verdict?.passed === false) hardFail = true
      if (failureProbe.restore && failureProbe.restore.ok === false) info(`index.html 还原失败（${failureProbe.restore.note}）：实例残留被挪走的文件，下次运行会按 pending-restore 修复`)
    }

    // 收尾再读一次分区：本机项被移除后偶发「复活」（见结果 reading_end，产品行为观察点）。
    await goHome(main)
    result.reading_end = await readHomeSpaceFacts(main)
    result.status = hardFail ? 'failed' : 'ok'
    writePhaseResult(join(outDir, 'result.json'), result)
    const steps = [result.local_open, result.local_remove, result.publish, result.withdraw]
    const codes = steps
      .filter((step) => step && typeof step === 'object' && (step as { passed?: boolean }).passed === false)
      .map((step) => (step as { code?: string }).code ?? 'STEP_FAILED')
    const notRunCodes = steps
      .filter((step) => step && typeof step === 'object' && (step as { not_run?: boolean }).not_run === true)
      .map((step) => (step as { code?: string }).code ?? 'STEP_NOT_RUN')
    console.log(JSON.stringify({
      ok: !hardFail,
      phase: opts.outDirName,
      failed_codes: codes,
      not_run_codes: notRunCodes,
      save_failure: result.save_failure ? { status: (result.save_failure as { status?: string }).status, restore: (result.save_failure as { restore?: { ok: boolean } }).restore } : undefined,
      evidence_dir: outDir,
    }))
    process.exitCode = hardFail ? 1 : 0
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePhaseResult(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: opts.outDirName, code: 'PHASE_ERROR', evidence_dir: outDir }))
    console.error(`[apps-refactor-space] 失败：${result.error as string}`)
    process.exitCode = 1
  } finally {
    cdp?.close()
  }
}

/** APPNAME-08 的取证步骤（挪文件 → 点保存 → 读失败文案 → 还原）。 */
interface SaveFailureProbeResult {
  status: 'ok' | 'not_run'
  reason?: string
  text?: string | null
  verdict?: ReturnType<typeof classifySaveFailureText>
  restore?: { ok: boolean; note?: string }
  path?: string | null
  clicked_text?: string | null
  buttons_after?: string[]
}

async function runSaveFailureProbe(
  main: CdpSession,
  cdp: CdpClient,
  repoRoot: string,
  instanceDir: string,
  state: SetupState,
  outDir: string,
): Promise<SaveFailureProbeResult> {
  void repoRoot
  void cdp
  const found = await findSessionFiles(instanceDir, state.session_id ?? '')
  const indexPath = genuiIndexPath(found.session_dir, state.app_b.app_id ?? '')
  if (!indexPath || !indexHtmlPresent(indexPath)) {
    return { status: 'not_run', reason: `B 的应用文件不在预期位置（${indexPath ?? '会话目录没找到'}），挪文件失败场景没法触发`, path: indexPath }
  }
  // 先修上次可能没还完的挪移（Ctrl-C/杀进程遗留 pending-restore.json，M8）。
  const repaired = restoreFromPending(indexPath)
  if (repaired.record) info(`发现未完成的挪移记录，还原${repaired.ok ? `成功（${repaired.note ?? 'ok'}）` : `失败（${repaired.note}）`}`)
  const moved = moveIndexHtmlAway(indexPath, `away-${Date.now()}`)
  if (!moved) return { status: 'not_run', reason: '挪走 index.html 失败', path: indexPath }
  // 挪移进行中的信号兜底：SIGINT/SIGTERM 先还原再退出（M8）。
  const disposeSignals = installRestoreSignalHandlers(indexPath)
  let restore: { ok: boolean; note?: string } = { ok: false, note: 'not_attempted' }
  info('已挪走 B 的 index.html，回对话点「保存到空间」')
  try {
    await enterProjectSession(main, state.project_id, state.session_id ?? '')
    // 卡片按钮状态是粘性组件态（transcript 不重挂就不复位）。先开一条空会话再回来，
    // 强制 transcript 重新挂载，B 的「保存到空间」按钮才会以可点形态出现。
    await startNewSession(main)
    await sleep(1200)
    await openExistingSession(main, state.session_id ?? '')
    await sleep(1500)
    // B 的卡片「保存到空间」与 A 的同名按钮并存：按卡片标题圈定，并要求容器含 B 标题、
    // 不含 A 标题（M6）——分不清就不点；文件挪走后 B 的 webview 加载失败不渲染，再兜底按
    // appId 圈定（排除带「取消保存到本机」的卡片，那是 A 的卡）。
    const saveLabel = CARD_ACTIONS.saveSpace[0] ?? '保存到空间'
    const cardTitle = state.app_b.myapps_row_name ?? state.app_b.title ?? ''
    // N5：卡片标题常是空串——排除约束用「A 的卡片标题」+「setup 从首页本机项记录的 A 实际名」，
    // 两者都空时由探针的结构化判歧义兜底（容器含第二张卡就不点）。
    const excludeTitles = [...new Set([state.app_a.title ?? '', state.app_a.local_item_label ?? ''])].filter((title) => title.length > 0)
    const scopedClick = await clickGenuiCardButtonByTitle(main, cardTitle, saveLabel, 25_000, { excludeTitles })
    if (scopedClick.ambiguous) info('按标题圈定容器同时含两张卡的标题：放弃点击（M6），不再兜底（宁可 not_run 不点错）')
    const clickedText = scopedClick.clicked ? scopedClick.text : scopedClick.ambiguous ? null : await clickCardActionScoped(main, state.app_b.app_id ?? '', CARD_ACTIONS.saveSpace)
    if (!clickedText) {
      return { status: 'not_run', reason: scopedClick.ambiguous ? '卡片容器分不清 A/B（容器同时含两个标题），没点击' : 'B 卡片上的「保存到空间」按钮点不到（可能仍是已保存态或被虚拟化）', path: indexPath }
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
    // 无论走到哪一步都把文件还原（还原事实写进结果；pending-restore 成功后清掉）。
    disposeSignals()
    restore = restoreIndexHtml(moved.saved_path, indexPath)
    if (restore.ok) clearPendingRestore(indexPath)
    info(`index.html 还原：${restore.ok ? `成功${restore.note ? `（${restore.note}）` : ''}` : `失败（${restore.note ?? '?'}）——实例残留被挪走的文件，见 pending-restore`}`)
  }
}

// ------------------------------------------------------------------ personal

async function cmdPersonal(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const instance = parseIntFlag(flags, 'instance')
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceRoot = resolve(requireFlag(flags, 'evidence-dir'))
  assertOutsideRepo(evidenceRoot, repoRoot, '证据目录')
  const projectId = requireFlag(flags, 'project-id')
  const personalSpaceName = optionalFlag(flags, 'personal-space-name') ?? '我的空间'
  const outDir = join(evidenceRoot, 'space', 'personal')
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const result: Record<string, unknown> = {
    schema_version: 1,
    space_kind: 'personal',
    project_id: projectId,
    personal_space_name: personalSpaceName,
    repo_head: pointer.session.head,
    generated_at: new Date().toISOString(),
  }
  let hardFail = false
  // H2：running 占位先落盘，connect 进 try，异常也有结果。
  writePhaseResult(join(outDir, 'result.json'), { ...result, status: 'running', note: '阶段进行中（占位，结束时覆盖）' })
  let cdp: CdpClient | null = null
  try {
    const { cdp: conn, main, activated } = await connectInstance(repoRoot, instance, instanceRoot)
    cdp = conn
    result.window_activated = activated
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
      result.local_open = { passed: false, not_run: true, code: 'NOT_RUN_NO_PROJECT' }
      result.local_remove = { passed: false, not_run: true, code: 'NOT_RUN_NO_PROJECT' }
      writePhaseResult(join(outDir, 'result.json'), result)
      console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', code: 'PROJECT_NOT_IN_PERSONAL_SPACE', evidence_dir: outDir }))
      process.exitCode = 0
      return
    }

    // 个人空间的 setup（两轮真实对话 + 保存），状态写 <E>/space/personal/state.json。
    const setupStatePath = stateFileFor(evidenceRoot, 'personal')
    const reuseState = flags.get('reuse') !== undefined ? readSetupState(setupStatePath) : null
    let reuseProblems: string[] = []
    if (reuseState) reuseProblems = await validateReuseState(reuseState, repoRoot, instance, instanceRoot)
    const reuse = Boolean(reuseState) && reuseProblems.length === 0
    if (reuseState && !reuse) info(`--reuse 校验不过（${reuseProblems.join('；')}），照常重新生成`)
    if (reuse && reuseState) {
      info('--reuse：跳过个人空间的生成与保存')
      writeResultJson(setupStatePath, reuseState)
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
          result.local_open = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
          result.local_remove = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
          await screenshotTo(main, outDir, 'composer-gate')
          await goHome(main)
          result.reading = await readHomeSpaceFacts(main)
          result.forbidden_scan = (result.reading as { forbidden_scan?: unknown }).forbidden_scan
          result.forbidden_word_matches = (result.reading as { forbidden_word_matches?: unknown }).forbidden_word_matches
          await screenshotTo(main, outDir, 'personal-reading')
          writePhaseResult(join(outDir, 'result.json'), result)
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
        result.local_open = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
        result.local_remove = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
        await screenshotTo(main, outDir, 'composer-gate')
        writePhaseResult(join(outDir, 'result.json'), result)
        console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', code: 'COMPOSER_GATE_CREDIT', evidence_dir: outDir }))
        process.exitCode = 0
        return
      }
      const setup = await runPersonalSetup(main, projectId, outDir, { instanceDir: pointer.instanceDir })
      result.setup_steps = setup.steps
      if (!setup.state) {
        if (setup.code === 'ENV_CREDIT_402') {
          // 个人空间模型调用 402（POLO_INSUFFICIENT_CREDIT）：环境问题，setup 记 not_run，
          // 读数照录，不算产品失败（会话 261212-* 的客户端日志有 402 原文）。
          result.status = 'setup_not_run_credit_402'
          result.setup = 'not_run'
          result.note = '个人空间模型轮次被服务端 402 POLO_INSUFFICIENT_CREDIT 拒绝（环境），setup/本机项操作记 not_run'
          result.local_open = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
          result.local_remove = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
          await goHome(main)
          result.reading = await readHomeSpaceFacts(main)
          result.forbidden_scan = (result.reading as { forbidden_scan?: unknown }).forbidden_scan
          result.forbidden_word_matches = (result.reading as { forbidden_word_matches?: unknown }).forbidden_word_matches
          await screenshotTo(main, outDir, 'personal-reading')
          writePhaseResult(join(outDir, 'result.json'), result)
          console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', code: 'ENV_CREDIT_402', evidence_dir: outDir }))
          process.exitCode = 0
          return
        }
        if (setup.env?.env_blocked) {
          // 模型/鉴权/管理服务故障（实测三类信号）：env_blocked，不算产品失败。
          result.status = 'env_blocked'
          result.setup = 'not_run'
          result.env_blocked = true
          result.env_signals = setup.env.signals
          result.env_evidence = setup.env.evidence
          result.note = `个人空间模型轮次命中环境受阻信号（${setup.env.signals.join('、')}）：setup 记 not_run（环境受阻），不算产品失败`
          result.local_open = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
          result.local_remove = { passed: false, not_run: true, code: 'NOT_RUN_SETUP_BLOCKED' }
          await goHome(main)
          result.reading = await readHomeSpaceFacts(main)
          result.forbidden_scan = (result.reading as { forbidden_scan?: unknown }).forbidden_scan
          result.forbidden_word_matches = (result.reading as { forbidden_word_matches?: unknown }).forbidden_word_matches
          await screenshotTo(main, outDir, 'personal-reading')
          writePhaseResult(join(outDir, 'result.json'), result)
          console.log(JSON.stringify({ ok: true, phase: 'personal', setup: 'not_run', env_blocked: true, code: 'ENV_SERVICE_FAILED', evidence_dir: outDir }))
          process.exitCode = 0
          return
        }
        result.status = 'setup_failed'
        writePhaseResult(join(outDir, 'result.json'), result)
        console.log(JSON.stringify({ ok: false, phase: 'personal', code: setup.code ?? 'SETUP_FAILED', evidence_dir: outDir }))
        process.exitCode = 1
        return
      }
      writeResultJson(setupStatePath, setup.state)
      result.setup_saved_at = setup.state.saved_at
      result.session_id = setup.state.session_id
    }

    // 个人空间的首页读数与操作（无发布周期、无失败文案取证）。
    const state = readSetupState(setupStatePath)
    await goHome(main)
    const reading = await readHomeSpaceFacts(main)
    result.reading = reading
    result.forbidden_scan = reading.forbidden_scan
    result.forbidden_word_matches = reading.forbidden_word_matches
    await screenshotTo(main, outDir, 'personal-reading')
    result.all_apps = await openAllAppsPage(main, outDir)
    await goHome(main)

    const appATitle = state?.app_a.title ?? ''
    const expectedLocalTestId = expectedLocalTestIdOf(state?.app_a)
    const localResolution = resolveByIdOrUniqueName(
      reading.local_items,
      expectedLocalTestId,
      appATitle || null,
      (item) => item.testid,
      (item) => item.label,
    )
    const localItem = localResolution.row
    result.local_item_of_a = localItem
      ? { testid: localItem.testid, label: localItem.label, matched_by: localResolution.matched_by }
      : { testid: null, label: null, matched_by: null, ambiguous: localResolution.ambiguous, id_missed: localResolution.id_missed, same_name_count: localResolution.same_name_count }
    if (localResolution.ambiguous) {
      result.local_open = { passed: false, not_run: true, code: 'LOCAL_ITEM_AMBIGUOUS', note: `同名本机项 ${localResolution.same_name_count} 行，不点击（H3）` }
      result.local_remove = { passed: false, not_run: true, code: 'LOCAL_ITEM_AMBIGUOUS', note: '本机项有歧义，移除不执行' }
    } else if (localResolution.id_missed) {
      result.local_open = { passed: false, not_run: true, code: 'LOCAL_ITEM_ID_MISSED', note: `本轮记录的本机项 id 没命中（期望 testid=${expectedLocalTestId}）：不按名字点另一行（N11）` }
      result.local_remove = { passed: false, not_run: true, code: 'LOCAL_ITEM_ID_MISSED', note: 'id 未命中，移除不执行' }
    } else if (localItem && state?.app_a.app_id) {
      const itemId = localItem.testid.replace(/^home-myapp-local-/, '')
      result.local_open = await openLocalApp(main, itemId, state.app_a.app_id, outDir, cdp as CdpClient)
      await goHome(main)
      const removal = await removeLocalApp(main, itemId, outDir, { label: localItem.label })
      const countBefore = Number.parseInt(removal.count_before ?? '', 10)
      const countAfter = Number.parseInt(removal.count_after ?? '', 10)
      const countDropped = Number.isFinite(countBefore) && Number.isFinite(countAfter) && countAfter === countBefore - 1
      result.local_remove = { ...removal, count_dropped: countDropped, passed: removal.passed && countDropped }
      if (!(removal.passed && countDropped)) hardFail = true
    } else {
      result.local_open = { passed: false, code: 'LOCAL_ITEM_NOT_FOUND' }
      result.local_remove = { passed: false, code: 'LOCAL_ITEM_NOT_FOUND' }
      hardFail = true
    }
    // 收尾再读一次分区：本机项被移除后偶发「复活」（见结果 reading_end，产品行为观察点）。
    await goHome(main)
    result.reading_end = await readHomeSpaceFacts(main)
    result.status = hardFail ? 'failed' : 'ok'
    writePhaseResult(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: !hardFail, phase: 'personal', evidence_dir: outDir }))
    process.exitCode = hardFail ? 1 : 0
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePhaseResult(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'personal', code: 'PHASE_ERROR', evidence_dir: outDir }))
    console.error(`[apps-refactor-space] 失败：${result.error as string}`)
    process.exitCode = 1
  } finally {
    cdp?.close()
  }
}

/** 个人空间里的 setup 主体（与 cmdSetup 同一套动作，写成可内联调用的形态）。 */
async function runPersonalSetup(
  main: CdpSession,
  projectId: string,
  outDir: string,
  envCtx: { instanceDir: string },
): Promise<{ code?: string; state: SetupState | null; steps: Record<string, unknown>; env?: EnvFailureEvidence }> {
  const steps: Record<string, unknown> = {}
  try {
    await enterProject(main, projectId)
    await startNewSession(main)
    const sessionId = await currentSessionId(main)
    const runTag = runTag4()
    info(`个人空间 setup（本轮唯一后缀 ${runTag}）：第一轮要应用 A`)
    const turnA = await sendAndAwaitTurn(main, messageAppA(runTag), outDir, envCtx)
    const summariesA = await readAppCardSummariesStable(main)
    const appAId = summariesA.at(-1)?.appId ?? null
    const appATitle = summariesA.at(-1)?.title ?? null
    const turnATail = turnA.reading.text.slice(-600)
    const credit402 = /余额不足|POLO_INSUFFICIENT_CREDIT/.test(turnATail)
    steps['turn-a'] = { passed: turnA.passed && Boolean(appAId), app_id: appAId, code: turnA.code, tail: turnATail.slice(-300), credit_402: credit402, env_signals: turnA.env?.signals }
    if (!turnA.passed || !appAId) {
      if (credit402) return { code: 'ENV_CREDIT_402', state: null, steps }
      if (turnA.env?.env_blocked) return { code: turnA.code ?? 'TURN_FAILED', state: null, steps, env: turnA.env }
      return { code: turnA.code ?? 'APP_A_NOT_FOUND', state: null, steps }
    }
    const turnB = await sendAndAwaitTurn(main, messageAppB(runTag), outDir, envCtx)
    const summariesB = await readAppCardSummariesStable(main)
    const appBId = summariesB.filter((card) => card.appId && card.appId !== appAId).at(-1)?.appId ?? null
    const appBTitle = summariesB.find((card) => card.appId === appBId)?.title ?? null
    steps['turn-b'] = { passed: turnB.passed && Boolean(appBId), app_id: appBId, code: turnB.code, env_signals: turnB.env?.signals }
    if (!turnB.passed || !appBId) {
      if (turnB.env?.env_blocked) return { code: turnB.code ?? 'TURN_FAILED', state: null, steps, env: turnB.env }
      return { code: turnB.code ?? 'APP_B_NOT_FOUND', state: null, steps }
    }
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
    const rowFacts = await collectSpaceRowFactsAfterSave(main, appBTitle ?? '', localItemTestId(localItemIdOf(appAId)))
    steps['row-facts'] = { row_id: rowFacts.row_id, row_name: rowFacts.row_name, ambiguous: rowFacts.ambiguous, note: rowFacts.note }
    return {
      state: {
        schema_version: 1,
        instance: 0,
        instance_root: '',
        project_id: projectId,
        session_id: turnB.session_id ?? sessionId,
        space_kind: 'personal',
        app_a: {
          app_id: appAId,
          title: appATitle,
          saved_local: savedLocal,
          buttons_after: stateA.buttons.map((b) => b.text),
          local_item_id: localItemIdOf(appAId),
          local_item_label: rowFacts.a_label,
        },
        app_b: {
          app_id: appBId,
          title: appBTitle,
          saved_space: savedSpace,
          buttons_after: stateB.buttons.map((b) => b.text),
          myapps_row_id: rowFacts.row_id,
          myapps_row_name: rowFacts.row_name ?? appBTitle ?? null,
        },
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
  assertOutsideRepo(evidenceRoot, repoRoot, '证据目录')
  const statePath = optionalFlag(flags, 'state') ?? stateFileFor(evidenceRoot, 'enterprise')
  const enterpriseSpaceName = optionalFlag(flags, 'enterprise-space-name') ?? '验收企业（POL-324）'
  const outDir = join(evidenceRoot, 'space', 'member')
  const state = readSetupState(statePath)
  if (!state) {
    writePhaseResult(join(outDir, 'result.json'), {
      schema_version: 1,
      status: 'setup_state_missing',
      note: `所有者 setup 状态文件读不到：${statePath}`,
      generated_at: new Date().toISOString(),
    })
    console.log(JSON.stringify({ ok: false, phase: 'member', code: 'SETUP_STATE_MISSING', evidence_dir: outDir }))
    process.exitCode = 1
    return
  }
  const pointerA = readSessionPointer(repoRoot, aInstance, aInstanceRoot)
  const diagPath = join(pointerA.instanceDir, 'config', 'logs', 'diag.log')
  const result: Record<string, unknown> = {
    schema_version: 1,
    owner: { instance: aInstance, instance_root: aInstanceRoot },
    member: { instance: bInstance, instance_root: bInstanceRoot },
    app_b: state.app_b,
    app_a: state.app_a,
    repo_head: pointerA.session.head,
    setup_saved_at: state.saved_at,
    session_id: state.session_id,
    generated_at: new Date().toISOString(),
  }
  let hardFail = false
  // H2：running 占位先落盘；整段 try/catch/finally——connect 失败、中途抛错都留结果。
  writePhaseResult(join(outDir, 'result.json'), { ...result, status: 'running', note: '阶段进行中（占位，结束时覆盖）' })
  try {
    // ---- 所有者侧：确保 B 未发布、A 在本机。
    {
      const { cdp, main } = await connectInstance(repoRoot, aInstance, aInstanceRoot)
      try {
        await goHome(main)
        const ownerReading = await readHomeSpaceFacts(main)
        result.owner_reading = { space_rows: ownerReading.space_rows, local_items: ownerReading.local_items, directory: ownerReading.directory }
        // 行定位（H3）：myapps 行 id 优先、标题唯一兜底；歧义 → not_run 不点击。
        const bNameHint = state.app_b.myapps_row_name ?? state.app_b.title ?? ''
        const rowResolution = resolveByIdOrUniqueName(
          ownerReading.space_rows,
          state.app_b.myapps_row_id ?? null,
          bNameHint || null,
          (row) => row.identity_key,
          (row) => row.name,
        )
        const rowB = rowResolution.row
        if (!rowB) {
          if (rowResolution.ambiguous) {
            result.owner_prepare = {
              passed: false,
              not_run: true,
              code: 'SPACE_ROW_AMBIGUOUS',
              note: `所有者首页「${bNameHint}」同名 ${rowResolution.same_name_count} 行且无 id 可依：不猜行，不点击`,
            }
          } else if (rowResolution.id_missed) {
            // N11：本轮记录的行 id 没命中——不按名字点另一行。
            result.owner_prepare = {
              passed: false,
              not_run: true,
              code: 'SPACE_ROW_ID_MISSED',
              note: `本轮记录的行 id（${state.app_b.myapps_row_id}）没命中：不按名字点另一行（N11）`,
            }
          } else {
            result.owner_prepare = {
              passed: false,
              code: 'SPACE_ROW_NOT_FOUND',
              note: `所有者首页没有 B 的空间保存行（${state.app_b.title}/${state.app_b.app_id}）`,
            }
            hardFail = true
          }
        } else {
          result.owner_prepare = { passed: true, b_publish_state: rowB.publish_state, b_name: rowB.name, matched_by: rowResolution.matched_by }
          const ownerRowId = rowB.identity_key ?? state.app_b.myapps_row_id ?? ''
          result.owner_row_id = ownerRowId
          if (rowB.publish_state === SPACE_LABELS.badgePublished) {
            info('所有者侧 B 已发布，先撤回（member 场景要求未发布起点）')
            const preStartedAt = new Date().toISOString()
            let preAction: SpaceRowActionReading = { passed: false, toast: null, badge_after: null }
            let preError: string | null = null
            try {
              preAction = await withdrawSpaceApp(main, ownerRowId, outDir)
            } catch (error) {
              preError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200)
            }
            result.owner_pre_withdraw = buildSpaceRowStep('withdraw', preAction, { status: 'not_run', passed: false, observed: '回到未发布起点的撤回，不参与判定对照', code: 'PRE_WITHDRAW' }, { diag_hits: scanDiagFailures(diagPath, preStartedAt, new Date().toISOString(), /my-apps/).hits, step_error: preError }, { deltaWaived: true })
          }
        }
        // A 的本机项（H3/N1/N11）：id 优先；id 有记录但没命中 → 不按名字凑，也不重存别的行。
        const appATitle = state.app_a.title ?? ''
        const expectedLocalTestId = expectedLocalTestIdOf(state.app_a)
        const resolveLocalA = (items: MyAppsReading['local_items']): RowResolution<MyAppsReading['local_items'][number]> =>
          resolveByIdOrUniqueName(items, expectedLocalTestId, appATitle || null, (item) => item.testid, (item) => item.label)
        let localResolution = resolveLocalA(ownerReading.local_items)
        let localA = localResolution.row
        if (!localA && !localResolution.ambiguous && !localResolution.id_missed && state.app_a.app_id && state.session_id) {
          // 本机项没了（比如 home 阶段移除过）：回对话把 A 重新保存到本机（不消耗模型轮次）。
          info('所有者侧 A 的本机项不在，回会话重新保存到本机（不消耗模型轮次）')
          await enterProjectSession(main, state.project_id, state.session_id)
          const clicked = await clickCardActionScoped(main, state.app_a.app_id ?? '', CARD_ACTIONS.saveDevice)
          await sleep(2000)
          result.owner_repin_a = { clicked: clicked, buttons_after: (await readGenuiCardState(main, state.app_a.app_id)).buttons.map((b) => b.text) }
          await goHome(main)
          const reReading = await readHomeSpaceFacts(main)
          localResolution = resolveLocalA(reReading.local_items)
          localA = localResolution.row
          result.owner_reading_after_repin = { local_items: reReading.local_items.map((item) => ({ testid: item.testid, label: item.label })) }
        }
        if (localResolution.ambiguous) result.a_local_ambiguous = { same_name_count: localResolution.same_name_count, note: '同名本机项多行，不点击' }
        if (localResolution.id_missed) result.a_local_id_missed = { expected_testid: expectedLocalTestId, note: '本轮记录的本机项 id 没命中：不按名字凑（N11）' }
        result.a_local_ready = Boolean(localA)
        result.a_name = localA?.label ?? appATitle
        result.b_name = rowB?.name ?? state.app_b.title
        if (!localA && !localResolution.ambiguous) {
          result.owner_prepare = { ...(result.owner_prepare as Record<string, unknown> | undefined), a_local_missing: true }
        }
      } finally {
        cdp.close()
      }
    }

    // ---- 成员侧：发布前目录读数（稳定读 + 基线；空间标签要证实，M2）。
    {
      const { cdp, main } = await connectInstance(repoRoot, bInstance, bInstanceRoot)
      try {
        await goHome(main)
        const memberBefore = await readHomeSpaceFacts(main)
        result.member_space_label = memberBefore.current_space_label
        let spaceLabelOk = memberBefore.current_space_label !== null && memberBefore.current_space_label.includes(enterpriseSpaceName)
        if (memberBefore.current_space_label !== null && !spaceLabelOk) {
          info(`成员实例当前不在企业空间（${memberBefore.current_space_label}），切回「${enterpriseSpaceName}」`)
          // 账号在多个企业空间里，必须按全名选条目（否则会切到第一个企业）。
          const backToEnterprise = await switchProductSpace(main, 'enterprise', enterpriseSpaceName)
          result.member_space_switch_back = backToEnterprise
          await goHome(main)
          const reRead = await readHomeSpaceFacts(main)
          result.member_space_label = reRead.current_space_label
          spaceLabelOk = reRead.current_space_label !== null && reRead.current_space_label.includes(enterpriseSpaceName)
        }
        if (memberBefore.current_space_label === null) {
          // M2：标签读不到不再跳过校验——如实记录并把目录读数降为不可证实。
          result.member_space_label_note = '当前空间标签读不到（product-space-current-label 不在）：目录读数按「空间未证实」处理'
        }
        result.member_space_label_ok = spaceLabelOk
        const memberDirectory = await readDirectoryStable(main)
        // N2：这里只照录发布前的原始快照；泄漏判定统一挪到「发布后」块用
        // judgeMemberPhaseVerdicts 组装——基线来自 setup 生成应用之前的
        // state.directory_baseline，不再拿本次读数自己跟自己比（那是恒通过的漏检）。
        result.member_before_read = { rows: memberDirectory.rows, read_ok: memberDirectory.read_ok, directory_title: memberDirectory.title, note: '发布前稳定快照（原始读数）；泄漏断言见 before_publish' }
        await screenshotTo(main, outDir, 'member-before')
      } finally {
        cdp.close()
      }
    }

    // ---- 所有者侧：发布 B（环境受阻分类同 home：diag 窗口 + toast）。
    {
      const { cdp, main } = await connectInstance(repoRoot, aInstance, aInstanceRoot)
      try {
        await goHome(main)
        info('所有者侧发布 B')
        const ownerRowId = (result.owner_row_id as string | undefined) ?? state.app_b.myapps_row_id ?? state.app_b.app_id ?? ''
        const bName = (result.b_name as string | null) ?? state.app_b.title ?? ''
        const publishStartedAt = new Date().toISOString()
        let publishAction: SpaceRowActionReading = { passed: false, toast: null, badge_after: null }
        let publishError: string | null = null
        try {
          publishAction = await publishSpaceApp(main, ownerRowId, bName, outDir)
        } catch (error) {
          publishError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200)
        }
        const publishEndedAt = new Date().toISOString()
        const ownerDirectory = await readDirectoryStable(main)
        // N6：环境证据只认带状态的（diag status≥500 或白名单 errorCode；超时类抛错也算），
        // toast「无法发布」仅旁证；目录对照由成员侧 after_publish 承担。
        const publishStep = buildSpaceRowStep('publish', publishAction, { status: 'not_run', passed: false, observed: '所有者侧发布动作，目录对照由成员侧 after_publish 承担', code: 'OWNER_PUBLISH' }, { diag_hits: scanDiagFailures(diagPath, publishStartedAt, publishEndedAt, /my-apps/).hits, step_error: publishError }, { deltaWaived: true })
        result.owner_publish = { ...publishStep, owner_directory: ownerDirectory.rows }
        if (!publishStep.passed && !publishStep.not_run) hardFail = true
      } finally {
        cdp.close()
      }
    }

    // ---- 成员侧：发布后目录读数（重新回首页拿新目录；空间未证实时 not_run）。
    {
      const { cdp, main } = await connectInstance(repoRoot, bInstance, bInstanceRoot)
      try {
        await goHome(main)
        await sleep(1500)
        const afterReading = await readDirectoryStable(main)
        const bName = (result.b_name as string | null) ?? ''
        const aName = (result.a_name as string | null) ?? ''
        const beforeSnapshot = result.member_before_read as { rows: string[]; read_ok: boolean } | undefined
        // N2：两步判定用 setup 生成应用之前的目录基线组装（纯函数 judgeMemberPhaseVerdicts）。
        const verdicts = judgeMemberPhaseVerdicts({
          directory_baseline: state.directory_baseline ?? null,
          before: beforeSnapshot ?? { rows: [], read_ok: false },
          after: { rows: afterReading.rows, read_ok: afterReading.read_ok },
          unpublished_name: bName || null,
          local_name: aName || null,
          space_label_ok: (result.member_space_label_ok as boolean | undefined) === true,
        })
        result.member_baseline = {
          directory_baseline: state.directory_baseline ?? null,
          baseline_source: 'setup 生成应用之前的目录快照（state.directory_baseline，企业空间目录共享）',
          baseline_rows_count: Array.isArray(state.directory_baseline) ? state.directory_baseline.length : null,
        }
        result.before_publish = { ...verdicts.before, directory: beforeSnapshot?.rows ?? [] }
        result.after_publish = { ...verdicts.after, directory: afterReading.rows, directory_title: afterReading.title }
        await screenshotTo(main, outDir, 'member-after')
        const ownerPublish = result.owner_publish as { env_blocked?: boolean; service_error?: boolean } | undefined
        const publishBlocked = ownerPublish?.env_blocked === true || ownerPublish?.service_error === true
        // 泄漏（before failed）是产品性失败，直接 hardFail（N8：优先于 after 缺失/环境受阻）；
        // 发布生效面被服务端挡住时 after 的失败不 hardFail（conclude 会降级 not_run）。
        if (verdicts.before.status === 'failed') hardFail = true
        if (!publishBlocked && verdicts.after.status === 'failed') hardFail = true
        if (publishBlocked) {
          result.after_publish = { ...(result.after_publish as Record<string, unknown>), note: '发布被服务端挡（环境受阻，证据见 owner_publish.env_evidence），after 失败由 conclude 降级 not_run' }
        }
      } finally {
        cdp.close()
      }
    }

    // ---- 收尾：撤回 B，把所有者空间恢复成未发布起点。
    {
      const { cdp, main } = await connectInstance(repoRoot, aInstance, aInstanceRoot)
      try {
        await goHome(main)
        const endRows = (await readHomeSpaceFacts(main)).space_rows
        const cleanupRowId = (result.owner_row_id as string | undefined) ?? state.app_b.myapps_row_id ?? ''
        const cleanupResolution = resolveByIdOrUniqueName(endRows, cleanupRowId || null, (result.b_name as string | null) ?? null, (row) => row.identity_key, (row) => row.name)
        const rowBEnd = cleanupResolution.row
        if (cleanupResolution.ambiguous || cleanupResolution.id_missed) {
          result.owner_cleanup_withdraw = {
            skipped: true,
            not_run: true,
            code: cleanupResolution.ambiguous ? 'SPACE_ROW_AMBIGUOUS' : 'SPACE_ROW_ID_MISSED',
            note: cleanupResolution.ambiguous
              ? `收尾撤回：同名行 ${cleanupResolution.same_name_count} 行且无 id 可依，不点击（如实留档）`
              : `收尾撤回：本轮记录的行 id（${cleanupRowId}）没命中，不按名字点另一行（N11）`,
          }
        } else if (rowBEnd?.publish_state === SPACE_LABELS.badgePublished) {
          info('收尾：撤回 B（恢复所有者空间的未发布起点）')
          try {
            result.owner_cleanup_withdraw = await withdrawSpaceApp(main, rowBEnd.identity_key ?? cleanupRowId, outDir)
          } catch (error) {
            result.owner_cleanup_withdraw = { passed: false, not_run: /timeout|timed?\s*out|超时/i.test(error instanceof Error ? error.message : String(error)), code: 'STEP_ERROR', note: `收尾撤回抛错：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 160)}` }
          }
        } else {
          // 发布失败时行仍是未发布态，没有撤回入口可点——如实记录，不硬点。
          result.owner_cleanup_withdraw = { skipped: true, note: `B 仍是 ${rowBEnd?.publish_state ?? '?'}，无需撤回` }
        }
      } finally {
        cdp.close()
      }
    }

    result.status = hardFail ? 'failed' : 'ok'
    writePhaseResult(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: !hardFail, phase: 'member', evidence_dir: outDir }))
    process.exitCode = hardFail ? 1 : 0
  } catch (error) {
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePhaseResult(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'member', code: 'PHASE_ERROR', evidence_dir: outDir }))
    console.error(`[apps-refactor-space] 失败：${result.error as string}`)
    process.exitCode = 1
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
  const setupState = readJson(join(spaceDir, 'setup', 'state.json'))
  const personalState = readJson(join(spaceDir, 'personal', 'state.json'))

  // H2：绑定校验——每个阶段结果必须比 setup 新、同构建（repo_head）、同会话（有则比）。
  // 绑定失败 → 该阶段输入带 binding 标记，对应场景记 not_run（旧轮次/旧构建的遗留文件不判题）。
  const factsOf = (state: Record<string, unknown> | null): { saved_at?: string | null; repo_head?: string | null; session_id?: string | null } =>
    state
      ? {
          saved_at: (state.saved_at as string | null) ?? null,
          repo_head: (state.repo_head as string | null) ?? null,
          session_id: (state.session_id as string | null) ?? null,
        }
      : {}
  // R5：绑定文案按阶段写实际依赖的状态文件名（personal 的 setup 状态落 personal/state.json），
  // 不再对所有阶段硬编码 setup/state.json。
  const bindingOf = (state: Record<string, unknown> | null, phase: Record<string, unknown> | null, stateFileLabel: string): { ok: boolean; problems: string[] } | undefined => {
    if (!phase) return undefined
    if (!state) return { ok: false, problems: [`${stateFileLabel} 缺失（读不到或形状不对），绑定无从校验——对应场景按旧遗留处理记 not_run`] }
    return judgePhaseBinding(factsOf(state), {
      generated_at: phase.generated_at as string | undefined,
      repo_head: (phase.repo_head as string | null | undefined) ?? undefined,
      session_id: (phase.session_id as string | null | undefined) ?? undefined,
    })
  }
  const bindings = {
    home: home ? bindingOf(setupState, home, 'setup/state.json') : undefined,
    personal: personal ? bindingOf(personalState, personal, 'personal/state.json') : undefined,
    member: member ? bindingOf(setupState, member, 'setup/state.json') : undefined,
  }

  // result.json 是磁盘上的只读投影：形状与 SpaceConcludeInputs 对齐（缺字段按 undefined 参与判定）。
  const setupResult = readJson(join(spaceDir, 'setup', 'result.json'))
  const inputs: SpaceConcludeInputs = {
    setup: setupResult
      ? {
          status: setupResult.status as string | undefined,
          app_a: setupState ? (setupState.app_a as SpaceConcludeInputs['setup'] extends { app_a?: infer R } ? R : never) : undefined,
          app_b: setupState ? (setupState.app_b as SpaceConcludeInputs['setup'] extends { app_b?: infer R } ? R : never) : undefined,
        }
      : undefined,
    home: home
      ? {
          status: home.status as string | undefined,
          binding: bindings.home,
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
          binding: bindings.personal,
          switch: personal.switch as SpaceConcludeInputs['personal'] extends { switch?: infer R } ? R : never,
          reading: personal.reading as SpaceConcludeInputs['personal'] extends { reading?: infer R } ? R : never,
          local_open: personal.local_open as SpaceConcludeInputs['personal'] extends { local_open?: infer R } ? R : never,
          local_remove: personal.local_remove as SpaceConcludeInputs['personal'] extends { local_remove?: infer R } ? R : never,
        }
      : undefined,
    member: member
      ? {
          status: member.status as string | undefined,
          binding: bindings.member,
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
    bindings,
    conclusions,
  }
  for (const conclusion of Object.values(conclusions)) {
    out.statuses[conclusion.status] = (out.statuses[conclusion.status] ?? 0) + 1
  }
  const outFile = join(spaceDir, 'conclusions.json')
  writePhaseResult(outFile, out)
  console.log(JSON.stringify({ ok: true, phase: 'conclude-space', out: outFile, statuses: out.statuses, bindings }))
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
