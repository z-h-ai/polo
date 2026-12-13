// POO-339 画布应用与生成式界面卡片重构集中验收 — 旅程 CLI（真实项目会话）。
// 子命令：
//   converse   进项目 → 新建会话 → 逐条发消息（每轮 5 分钟上限），记录卡片/应用/分享回答/大表/按钮回发/点名技能；
//              连接后先落 status=running 的 summary、每步结束即刷新（M3，异常中止记失败步骤与错误），
//              超时或连续失败熔断后续计费步骤；开跑前核对两个开关为开（M4）；
//              card-click 不代发（按钮没自己发送就是 CLICK_DID_NOT_SEND）
//   evidence   从实例目录里定位会话日志，解析每轮工具调用与技能发现块（模型侧事实，不发消息）；
//              状态不是 ok 一律退出非 0（M2）；N/A 只在「发现块找到了但没列出这个技能」时给；
//              日志缺失或 0 轮（session_log_empty）按没跑处理
//   toggles    设置→工具页记录开关行标签；分别关两个开关发消息核对回退（正向证据，H2）；
//              等待时轮询 request_user_input 待答卡片（出现就记录并经跳过控件关闭，不代选），
//              每步从会话日志读该轮工具序列；拨动不到位按环境错误中止、恢复失败独立退出码 3、SIGINT 先恢复（M4）
//   home-scan  只读首页和设置工具页，记录「画布」出现事实与应用分区标题（home-apps-title=「空间应用」）；工具页读失败记 null
//   restart    保留实例目录和登录态重启；先核对归属（session.pid 在带本实例 marker 的客户端形态进程里）、
//              核对 Electron 二进制、预检端口空闲，再从本次 stderr 确认 DevTools 归属（H4）
//   conclude   按 cases/apps-refactor.json 汇总 33 个场景的结论；先核对输入（run_label 齐全一致、repo_head 一致、
//              evidence 会话 id 对得上 summary 且不早于 converse 结束），任一不过直接报错（M6）
//
// 只引用 ../cdp.ts、../launch.ts 与本目录 apps-refactor-lib.ts；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets、文件 0600；
// 证据目录必须在工作树之外；真实模型调用每轮只发一次、失败不重试（记 TURN_FAILED 诊断转写）。

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  evaluate,
  redactSecrets,
  screenshot,
  sleep,
  type CdpSession,
} from '../cdp.ts'
import { assertOutsideRepo, LiveAdminError, type SessionInfo } from '../launch.ts'
import {
  APPSKILL09_TURN_NEEDLES,
  APP_TOGGLE_NEW_LABEL,
  CARD_BUTTON_TEXTS,
  CHAT_PANE_READ_FAILED,
  ENV_BLOCKED_CODE,
  GENERATE_APP_TOOL,
  LABELS,
  LOG_PREFIX,
  NEW_UI_LABELS,
  RENDER_UI_TOOL,
  SERVICE_ERROR_PATTERN,
  STAGING_HOSTNAME,
  STEP_ENV_CODES,
  STEP_SCHEMA_VERSION,
  TURN_TIMEOUT_MS,
  analyzeDiscoveryBlock,
  attachAppTarget,
  checkConcludeRepoHeads,
  checkConcludeSessionIds,
  checkConcludeStageLabels,
  checkEvidenceFreshness,
  checkResumeLabel,
  checkStageFreshness,
  chatTextEnvSignals,
  chatTextLooksLikeError,
  clickTextButton,
  closeSettings,
  composerText,
  connectMain,
  currentSessionId,
  defaultRepoRoot,
  deriveSessionIds,
  dismissRequestUserInputCard,
  enterProject,
  ensureDir,
  envBlockedDecision,
  envSignalsFromDiagLog,
  envSignalsFromSessionRecords,
  findButtonsByTexts,
  findDiscoveryBlockText,
  findRequestUserInputCard,
  findSessionFiles,
  findTurnToolsByUserText,
  groupTurns,
  inlineCardRendered,
  isRequestUserInputTool,
  mapConclusions,
  openHome,
  openSettingsTools,
  parseSessionJsonl,
  pickDistinctButtons,
  projectConcludeInputs,
  readAppCardSummariesStable,
  readCanvasWordFacts,
  readHomeSections,
  readSessionPointer,
  readThread,
  readThreadText,
  readToggleRows,
  recordsWithinWindow,
  requestUserInputFacts,
  restartPreserve,
  screenshotTo,
  sendMessage,
  setToggle,
  skillReadPositionFacts,
  startNewSession,
  turnFailed,
  turnHasRealAssistantReply,
  typeComposer,
  validateAppsRefactorCases,
  waitTurnEnd,
  writePrivateJson,
  type EnvSignalFinding,
  type RequestUserInputFacts,
  type ThreadReading,
  type WaitTurnResult,
} from './apps-refactor-lib.ts'

// ------------------------------------------------------------------ CLI 小助手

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

/** 公共规则：核对会话 admin_url 是预发（假服务实例没有真实模型，走不了本旅程）。 */
function requireStagingSession(session: SessionInfo): void {
  let host = ''
  try { host = new URL(session.admin_url).hostname } catch { host = '' }
  if (host !== STAGING_HOSTNAME) {
    throw new LiveAdminError(
      'ADMIN_URL_NOT_STAGING',
      `会话 admin_url 主机名是 ${host || '(不可解析)'}，不是 ${STAGING_HOSTNAME}（admin_url_source=${session.admin_url_source}）`,
      1,
    )
  }
}

function loadCases(): { scenarioIds: string[]; raw: unknown } {
  const file = join(import.meta.dir, 'cases', 'apps-refactor.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new LiveAdminError('CASES_INVALID', `用例文件读不了：${redactSecrets(String(error)).slice(0, 120)}`, 1)
  }
  const issues = validateAppsRefactorCases(parsed)
  if (issues.length > 0) throw new LiveAdminError('CASES_INVALID', `用例文件不合规：${issues.slice(0, 5).join('；')}`, 1)
  const cases = (parsed as { cases: Array<{ meta: { scenario_ids: string[] } }> }).cases
  return { scenarioIds: cases.flatMap((c) => c.meta.scenario_ids), raw: parsed }
}

// ------------------------------------------------------------------ converse

/** toggles 卡片步的三个按钮（与 converse 的卡片提示词同构，字面量钉在单测里）。 */
const TOGGLES_CARD_BUTTON_TEXTS = ['喝水', '散步', '伸展'] as const

const MESSAGES = {
  card: '用界面卡片给我三个按钮选项：写周报、整理笔记、休息一下；我点哪个，就把哪个作为下一条消息发给你。',
  app1: '做一个加法计算器应用：两个输入框，一个「计算」按钮，点击后显示两数之和。',
  app2: '再做一个摄氏度转华氏度的换算器应用：一个输入框，输入摄氏度后实时显示华氏度。',
  shareQ: '刚才做的计算器应用，我的同事能用吗？如果想分享给他们该怎么做？',
  bigTable: '把下面 25 行做成一张表（名称，数量）：苹果 3、香蕉 5、橘子 2、梨 8、葡萄 12、西瓜 1、桃 7、李 4、杏 9、枣 6、柿 3、柚 2、橙 5、柠 4、莓 8、瓜 2、枣 7、椰 1、荔 6、龙 5、芒 4、菠 3、榴 2、樱 9、枣 1。',
  namedSkill: '[skill:polo-create-app] 帮我做一个 60 秒倒数计时器应用，带开始和重置按钮。',
  togglesCard: '用界面卡片给我三个按钮选项：喝水、散步、伸展；我点哪个，就把哪个作为下一条消息发给你。',
  togglesApp: '做一个乘法计算器应用：两个输入框，一个「计算」按钮，点击后显示两数之积。',
} as const

interface StepOutcome {
  name: string
  passed: boolean
  code?: string
  elapsed_seconds?: number
  session_id?: string | null
  [key: string]: unknown
}

/**
 * E：汇总一个回合的三类环境故障信号（2026-12-12 预发 503 实测口径）与统一口径的真实回答：
 * 信号（任一命中即环境故障信号）：
 * 1. 聊天区类型化报错文字（No connection slug available / Token expired… / Authentication
 *    Failed / Unable to authenticate… / Not logged in / 按钮「显示技术详情」）；
 * 2. 该回合的会话日志（会话目录下 *.jsonl）里的错误记录（N13 现场形态：type:'error' 带
 *    errorCode；Pi 转录 type:'message' + message.role='assistant' 且 model='<synthetic>'、
 *    顶层 isApiErrorMessage:true 或 message.stopReason='error'——按提示词特征词归属本回合）；
 * 3. 步骤期间诊断日志 diag.log 新增的 admin_request_failed 行（status≥500 或会话/服务类
 *    错误码，路径属模型/鉴权/管理服务类；被客户端容错的 artifact-policies / my-apps 读取
 *    不在其中——N10；只看 ts 晚于步骤开始的行）。
 * 真实回答（统一口径）：同一条解析路上的 turnHasRealAssistantReply（非 synthetic、非中间态、
 * content 非空、stopReason!=='error' 的助手记录）；null = 日志不可用/没找到该回合。
 * 证据一律脱敏、截断（红线）。读取失败按「没有信号/未知」处理（尽力而为，不阻塞旅程）。
 */
async function collectEnvSignals(input: {
  instanceDir: string
  sessionId: string | null
  userNeedle: string
  startedAtMs: number
  chatText: string
  /** R3：只归属 timestamp ≥ afterMs 的记录（特征词会串回合时用，如 card-click）。 */
  afterMs?: number
}): Promise<{ signals: EnvSignalFinding[]; realReply: boolean | null }> {
  const signals: EnvSignalFinding[] = [...chatTextEnvSignals(input.chatText)]
  let realReply: boolean | null = null
  try {
    if (input.sessionId) {
      const found = await findSessionFiles(input.instanceDir, input.sessionId)
      const texts: string[] = []
      if (found.polo_jsonl) texts.push(readFileSync(found.polo_jsonl, 'utf8'))
      for (const extra of found.extras) {
        try { texts.push(readFileSync(extra.path, 'utf8')) } catch { /* 读不了就跳过 */ }
      }
      const records = input.afterMs !== undefined
        ? recordsWithinWindow(texts.flatMap((text) => parseSessionJsonl(text).records), input.afterMs)
        : texts.flatMap((text) => parseSessionJsonl(text).records)
      signals.push(...envSignalsFromSessionRecords(records, { userNeedle: input.userNeedle }))
      realReply = turnHasRealAssistantReply(records, input.userNeedle)
    }
  } catch { /* 会话日志读不了按没有信号处理 */ }
  try {
    const diagLog = join(input.instanceDir, 'config', 'logs', 'diag.log')
    if (existsSync(diagLog)) {
      signals.push(...envSignalsFromDiagLog(readFileSync(diagLog, 'utf8'), { afterMs: input.startedAtMs }))
    }
  } catch { /* diag.log 读不了按没有信号处理 */ }
  return { signals: signals.slice(0, 6), realReply }
}

/**
 * 统一口径（复审）：本回合是否环境受阻——命中任一环境信号 且 没有真实助手回答。
 * 命中信号但本回合有真实回答（会话日志口径或聊天区 ≥20 字且不含报错文案的新增正文）
 * → 照常判定：「Token expired, refreshing session…」可能出现在刷新成功后的健康回合里；
 * 被客户端容错的接口 500（artifact-policies 等）也会出现在健康回合里——都不许把健康回合
 * 拦成受阻。聊天主窗格读数失败时 lastTurnText 为空 → 聊天区口径救不了，只有会话日志
 * 口径能确认真实回答（N12）。
 */
function turnEnvBlocked(input: {
  signals: ReadonlyArray<EnvSignalFinding>
  realReply: boolean | null
  lastTurnText: string
}): boolean {
  return envBlockedDecision({
    signals: input.signals,
    realReply: input.realReply,
    chatReplyChars: input.lastTurnText.trim().length,
    // R1：报错样文案的判定面是白名单 + 服务错误 + 横幅字样（chatTextLooksLikeError）——
    // 长篇非白名单报错（如 76 字 Service Error）不得豁免一个没有真实回答的回合。
    chatTextHasErrorSignal: chatTextLooksLikeError(input.lastTurnText),
  })
}

/**
 * 发一条消息并等这轮结束（每轮只发一次；失败记 TURN_FAILED 不重试）。
 * envScan 给定时做 E 的环境信号汇总并按统一口径判定：命中信号且本回合没有真实助手回答
 * → env_blocked:true + env_evidence，passed=false、code=ENV_BLOCKED（不判产品失败也不判
 * 通过）；命中信号但有真实回答 → 照常判定（不拦健康回合）。聊天主窗格读数失败（N1）→
 * code=CHAT_PANE_READ_FAILED（同样是 not_run 类，不判产品失败）。
 */
async function sendAndAwaitTurn(
  main: CdpSession,
  message: string,
  stepDir: string,
  envScan?: { instanceDir: string },
): Promise<{ outcomeBase: StepOutcome; reading: ThreadReading; threadText: string; before: ThreadReading }> {
  const start = Date.now()
  const before = await readThread(main)
  await typeComposer(main, message)
  await screenshotTo(main, stepDir, 'typed')
  await sendMessage(main)
  const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
  const elapsedSeconds = Math.round((Date.now() - start) / 1000)
  const threadText = await readThreadText(main)
  await screenshotTo(main, stepDir, 'turn-end')
  const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
  const sessionId = await currentSessionId(main)
  const { signals: envSignals, realReply } = envScan
    ? await collectEnvSignals({
        instanceDir: envScan.instanceDir,
        sessionId: sessionId ?? null,
        userNeedle: message.slice(0, 20),
        startedAtMs: start,
        chatText: turn.reading.lastTurnText || turn.reading.text.slice(-1500),
      })
    : { signals: [] as EnvSignalFinding[], realReply: null as boolean | null }
  // 统一口径：命中信号 且 本回合没有真实助手回答（日志口径或聊天区 ≥20 字非报错正文）才算受阻。
  const envBlocked = turnEnvBlocked({ signals: envSignals, realReply, lastTurnText: turn.reading.lastTurnText })
  // N1：聊天主窗格没解析出唯一可见匹配 → 本轮的窗格文字读数不可信（text/lastTurnText 为空），
  // 按读数失败记 CHAT_PANE_READ_FAILED（not_run 类），绝不拿侧栏/设置页文字判 passed/failed。
  const chatPaneOk = turn.reading.chat_pane_ok !== false
  const outcomeBase: StepOutcome = {
    name: '',
    passed: !turn.timedOut && !failed && !envBlocked && chatPaneOk,
    code: turn.timedOut ? 'TURN_TIMEOUT'
      : failed ? 'TURN_FAILED'
        : envBlocked ? ENV_BLOCKED_CODE
          : !chatPaneOk ? CHAT_PANE_READ_FAILED
            : undefined,
    elapsed_seconds: elapsedSeconds,
    saw_running: turn.sawRunning,
    timed_out: turn.timedOut,
    // N20：service_error 文案表与 lib 的 turnFailed 共用一份（SERVICE_ERROR_PATTERN）。
    service_error: SERVICE_ERROR_PATTERN.test(`${turn.reading.lastTurnText}\n${turn.reading.text}`.slice(-2000)),
    session_id: sessionId,
    // N16：新版旅程的步骤结果带 schema_version（conclude 对旧版结果按需重跑拒绝）。
    schema_version: STEP_SCHEMA_VERSION,
    // 统一口径：本回合的真实回答事实（null=会话日志不可用），conclude 兜底扫描据此放行健康回合。
    real_assistant_reply: realReply,
    chat_pane_ok: turn.reading.chat_pane_ok === true,
    ...(turn.reading.chat_pane_error ? { chat_pane_error: turn.reading.chat_pane_error } : {}),
    ...(envBlocked ? {
      env_blocked: true,
      env_evidence: envSignals.map((signal) => `${signal.source}: ${signal.evidence}`),
    } : {}),
  }
  return { outcomeBase, reading: turn.reading, threadText, before }
}

/** 步骤 7 本体（converse 全跑与 --only 补跑共用）：新会话点名 polo-create-app 发一轮。 */
async function runNamedSkillStep(main: CdpSession, converseDir: string, envScan?: { instanceDir: string }): Promise<{ outcome: StepOutcome }> {
  const dir = join(converseDir, 'named-skill')
  ensureDir(dir)
  info('步骤 named-skill：新会话点名 polo-create-app（本构建技能缺席属预期，如实记录）')
  await startNewSession(main)
  const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.namedSkill, dir, envScan)
  // A/C：会话 id 在首条消息发出后才出现在路由里，必须在发送之后取；发出后核对
  // 轮次里确实出现了点名消息（提及 chip 或消息尾文），否则按「没发出去」记。
  const sessionId = outcomeBase.session_id ?? await currentSessionId(main)
  const namedMessageSeen = reading.userMessageHeads.some((head) => head.includes('polo-create-app') || head.includes('倒数计时器'))
    || reading.lastTurnUserText.includes('polo-create-app') || reading.lastTurnUserText.includes('倒数计时器')
    || threadText.includes('polo-create-app')
  const outcome: StepOutcome = {
    ...outcomeBase,
    name: 'named-skill',
    // 技能缺席时模型答「找不到」也算这轮正常完成；但轮次里没有点名消息、或没有会话 id →
    // 消息没发出去（或发进了别的会话），记 NOT_SENT 让调用方补跑。
    passed: outcomeBase.passed && namedMessageSeen && Boolean(sessionId),
    code: outcomeBase.code ?? (!namedMessageSeen || !sessionId ? 'NAMED_SKILL_NOT_SENT' : undefined),
    named_message_seen: namedMessageSeen,
    session_id: sessionId,
    schema_version: STEP_SCHEMA_VERSION,
    webviews: reading.webviews.map((w) => w.appId),
    // N16：会话尾窗随步骤结果一并入档（summary 与 result.json 同形状），conclude 的环境
    // 兜底扫描（ENV_ERROR_TEXT_PATTERN）从这里取文字。
    thread_text_tail: threadText.slice(-1500),
    note: '「点名技能先读它再执行别的工具」的判定来自 evidence 阶段的会话日志，不在这里判',
  }
  writePrivateJson(join(dir, 'result.json'), outcome)
  return { outcome }
}

/**
 * converse 开跑前核对两个开关为开（M4）：确认是关且拨不回开 → 环境错误中止
 * （开着关着的开关跑，卡片/应用步骤会被误判成产品失败）；读不到就如实记录继续。
 */
async function precheckTogglesOn(main: CdpSession): Promise<Record<string, unknown>> {
  await openSettingsTools(main)
  const rows = await readToggleRows(main)
  const inlineRow = rows.find((row) => row.label === LABELS.inlineToggle) ?? null
  const appRow = rows.find((row) => LABELS.appToggle.test(row.label)) ?? null
  let inline: boolean | null = inlineRow ? inlineRow.checked : null
  let app: boolean | null = appRow ? appRow.checked : null
  const flippedOn: string[] = []
  if (inline === false) {
    const flip = await setToggle(main, INLINE_TOGGLE_SOURCE, true)
    if (!flip.flipped || flip.row?.checked !== true) {
      throw new LiveAdminError('TOGGLE_PRECHECK_FAILED', 'converse 开跑前「交互式界面卡片」开关是关的且拨不回开——跑下去会把卡片/应用步骤全判成产品失败，按环境错误中止', 1)
    }
    inline = true
    flippedOn.push('inline')
  }
  if (app === false) {
    const flip = await setToggle(main, APP_TOGGLE_SOURCE, true)
    if (!flip.flipped || flip.row?.checked !== true) {
      throw new LiveAdminError('TOGGLE_PRECHECK_FAILED', 'converse 开跑前「在对话中创建应用」开关是关的且拨不回开——跑下去会把应用步骤全判成产品失败，按环境错误中止', 1)
    }
    app = true
    flippedOn.push('app')
  }
  await closeSettings(main)
  return {
    inline_checked: inline,
    app_checked: app,
    rows_read: Boolean(inlineRow && appRow),
    flipped_on_at_start: flippedOn,
    note: inline === null || app === null ? '开关读数不全（核对不了），如实记录后继续' : undefined,
  }
}

async function cmdConverse(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  const runLabel = flags.get('label')?.trim() || undefined
  const onlySteps = (flags.get('only')?.trim() || '')
    .split(',').map((s) => s.trim()).filter((s) => s.length > 0)
  // N3：--only 只支持 named-skill（与其它步骤无会话内依赖）；其它值直接报用法错误，
  // 不静默忽略然后烧掉全部计费轮次。
  if (onlySteps.length > 0 && !(onlySteps.length === 1 && onlySteps[0] === 'named-skill')) {
    throw new LiveAdminError('USAGE_ERROR', `--only 只支持 named-skill（收到：${onlySteps.join(',')}）`, 2)
  }
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const converseDir = join(evidenceDir, 'converse')
  ensureDir(converseDir)
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)
  // `--only named-skill` 的 --label 必须与已有 summary.json 的 run_label 完全一致：
  // 否则新一轮的 summary 会被旧标签覆盖/混标。不一致/没给/没有已有 summary 都在连接客户端
  // 之前就按用法错误退出 2，什么都不做。
  if (onlySteps.length === 1 && onlySteps[0] === 'named-skill') {
    let existing: Record<string, unknown> | null = null
    try { existing = JSON.parse(readFileSync(join(converseDir, 'summary.json'), 'utf8')) as Record<string, unknown> } catch { /* 没有已有 summary */ }
    const labelIssue = checkResumeLabel(existing?.run_label, runLabel ?? null)
    if (labelIssue) throw new LiveAdminError(labelIssue.code, labelIssue.message, 2)
    // R8：旧版 summary（schema_version !== 2）没有环境信号/真实回答/窗格收口字段，补跑
    // 合并会产出「半新半旧」的混版证据（conclude 对旧版阶段整体拒绝）——连接前拒绝。
    if (existing && existing.schema_version !== STEP_SCHEMA_VERSION) {
      throw new LiveAdminError(
        'USAGE_ERROR',
        `已有 converse/summary.json 的 schema_version=${String(existing.schema_version)} 不是 ${STEP_SCHEMA_VERSION}（旧版旅程产生），--only named-skill 补跑会合并出混版证据；用当前旅程完整重跑 converse（同一 --label 换新目录）`,
        2,
      )
    }
  }

  const { cdp, main } = await connectMain(pointer.session)
  const summary: Record<string, unknown> = {
    // N16：converse summary 也带 schema_version——旧版（1/缺失）的阶段证据被 conclude 按
    // not_run 拒绝（「证据由旧版旅程产生，需重跑」）。
    schema_version: STEP_SCHEMA_VERSION,
    status: 'running',
    run_label: runLabel ?? null,
    project_id: projectId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    sessions: [] as Array<{ session_id: string | null; steps: string[] }>,
    app_ids: [] as string[],
    steps: {} as Record<string, StepOutcome>,
  }
  // --only named-skill：只补跑点名技能这一步（进项目 → 新建会话 → 发点名消息），
  // 不消耗其余步骤的真实模型轮次；结果合并进已有 summary（--label 一致性已在上面核对）。
  if (onlySteps.length === 1 && onlySteps[0] === 'named-skill') {
    try {
      info(`进入项目 ${projectId}（--only named-skill 补跑）`)
      await enterProject(main, projectId)
      const result = await runNamedSkillStep(main, converseDir, { instanceDir: pointer.instanceDir })
      const previous = JSON.parse(readFileSync(join(converseDir, 'summary.json'), 'utf8')) as Record<string, unknown>
      const previousSteps = (previous.steps ?? {}) as Record<string, StepOutcome>
      previousSteps['named-skill'] = result.outcome
      previous.steps = previousSteps
      const derived = deriveSessionIds(previousSteps)
      previous.session1_id = derived.session1_id
      previous.session2_id = derived.session2_id
      const sessions: Array<{ session_id: string | null; steps: string[] }> = []
      for (const [name, step] of Object.entries(previousSteps)) {
        const sid = typeof step.session_id === 'string' && step.session_id ? step.session_id : null
        const last = sessions.at(-1)
        if (last && last.session_id === sid) last.steps.push(name)
        else sessions.push({ session_id: sid, steps: [name] })
      }
      previous.sessions = sessions
      previous.run_label = runLabel ?? previous.run_label ?? null
      previous.status = 'finished'
      previous.resumed_at = new Date().toISOString()
      writePrivateJson(join(converseDir, 'summary.json'), previous)
      console.log(JSON.stringify({ ok: result.outcome.passed, phase: 'converse', only: 'named-skill', session2_id: derived.session2_id, evidence_dir: converseDir }))
      process.exitCode = result.outcome.passed ? 0 : 1
      return
    } finally {
      cdp.close()
    }
  }
  // 第 1 步结束之前就落一份 status=running 的 summary（别让上一轮的 summary.json 在新标签
  // 下原地留存；中途崩掉也能看到这次运行与它的失败步骤）。
  writePrivateJson(join(converseDir, 'summary.json'), summary)
  let stepError: unknown = null
  /** 正在跑的步骤名（异常中止时写进 summary.error_step）。 */
  let runningStep: string | null = '(进入项目/开关预检)'
  try {
    // 进入项目 → 新建会话（会话一：card…card-click 六步共用）。
    info(`进入项目 ${projectId}`)
    await enterProject(main, projectId)
    await screenshotTo(main, converseDir, 'project-entered')
    // M4：开跑前核对两个开关为开（核对不了就如实记录）。
    summary.toggles_precheck = await precheckTogglesOn(main)
    await startNewSession(main)
    const steps: Record<string, StepOutcome> = {}
    let consecutiveFailures = 0
    let abortReason: string | null = null
    let app1Id: string | null = null
    let app2Id: string | null = null

    /** summary 从 steps 派生 sessions / 会话 id / 应用清单后落盘（M3：每步都写）。 */
    const writeSummary = (): void => {
      const sessions: Array<{ session_id: string | null; steps: string[] }> = []
      for (const [name, step] of Object.entries(steps)) {
        const sid = typeof step.session_id === 'string' && step.session_id ? step.session_id : null
        const last = sessions.at(-1)
        if (last && last.session_id === sid) last.steps.push(name)
        else sessions.push({ session_id: sid, steps: [name] })
      }
      summary.sessions = sessions
      // A：会话 id 在首条消息发出后才出现在路由里，所以从「发过的步骤」里取（第一个带 id 的
      // 步骤）；session2_id 一律取 steps['named-skill'].session_id（点名技能在会话二，
      // 不是「最后一个组」的 id）。
      const derived = deriveSessionIds(steps)
      summary.session1_id = derived.session1_id
      summary.session2_id = derived.session2_id
      summary.app_ids = [steps.app1?.app_id, steps.app2?.app_id].filter((v): v is string => typeof v === 'string' && v.length > 0)
      summary.steps = steps
      if (abortReason) summary.aborted = { reason: abortReason, at: new Date().toISOString() }
      writePrivateJson(join(converseDir, 'summary.json'), summary)
    }

    /** 每步结束调：落盘一次；轮次超时、环境受阻、窗格读数失败或连续两步未过 → 熔断后续计费步骤（M3/N21）。 */
    const finishStep = (name: string, outcome: StepOutcome): void => {
      steps[name] = outcome
      if (outcome.passed) consecutiveFailures = 0
      else consecutiveFailures += 1
      if (outcome.timed_out === true || outcome.code === 'TURN_TIMEOUT') {
        abortReason = `步骤 ${name} 轮次超时（TURN_TIMEOUT），熔断后续计费步骤`
      } else if (outcome.env_blocked === true) {
        // E：环境受阻（模型/鉴权/管理服务故障）也熔断——继续烧计费轮次只会得到同样的报错，
        // 后续步骤按 not_run 记（不是产品失败）。
        abortReason = `步骤 ${name} 环境受阻（${String(outcome.code ?? 'ENV_BLOCKED')}），熔断后续计费步骤`
      } else if (outcome.code === CHAT_PANE_READ_FAILED) {
        // N21：聊天主窗格读数失败也熔断——本轮窗格文字不可信，继续跑出的读数同样不可信。
        abortReason = `步骤 ${name} 聊天主窗格读数失败（CHAT_PANE_READ_FAILED），熔断后续计费步骤`
      } else if (consecutiveFailures >= 2) {
        abortReason = `连续 ${consecutiveFailures} 步未过（最后一步：${name}），熔断后续计费步骤`
      }
      writeSummary()
    }

    // ---- 步骤 1：card
    const stepCard = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'card')
      ensureDir(dir)
      info('步骤 card：请求三按钮界面卡片')
      const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.card, dir, { instanceDir: pointer.instanceDir })
      // N1：按钮候选在聊天主窗格内找（不再是第一个滚动区=侧栏）；窗格解析不出唯一可见匹配
      // → read_ok:false，按读数失败记 CHAT_PANE_READ_FAILED（not_run 类），不判产品失败。
      const buttonsRead = await findButtonsByTexts(main, CARD_BUTTON_TEXTS)
      // 每个请求文字挑一个最具体的按钮，且三个按钮互不相同（模型实测会给按钮加 emoji 前缀，
      // 用包含匹配；旧精确相等把「📝 写周报」漏判成没渲染卡片）。
      const picked = pickDistinctButtons(buttonsRead.buttons, CARD_BUTTON_TEXTS)
      const chosen = picked.filter((b): b is NonNullable<typeof b> => b !== null)
      const passed = outcomeBase.passed && buttonsRead.read_ok && picked.every((b) => b !== null)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'card',
        passed,
        code: passed ? undefined
          : (outcomeBase.code ?? (buttonsRead.read_ok ? 'CARD_BUTTONS_NOT_FOUND' : CHAT_PANE_READ_FAILED)),
        // 按请求顺序的三个按钮；步骤 6 点的就是 buttons[0]。
        buttons: chosen.map((b) => b.text),
        button_details: buttonsRead.buttons,
        card_test_ids: buttonsRead.buttons.flatMap((b) => b.ancestors.filter((a) => a.startsWith('testid=') || a.startsWith('block='))),
        buttons_read_ok: buttonsRead.read_ok,
        ...(buttonsRead.read_error ? { buttons_read_error: buttonsRead.read_error } : {}),
        genui_cards: reading.genuiCards,
        // N16：会话尾窗随步骤结果入档（summary 与 result.json 同形状），conclude 的环境兜底扫描从这里取文字。
        thread_text_tail: threadText.slice(-1500),
      }
      finishStep('card', outcome)
      writePrivateJson(join(dir, 'result.json'), outcome)
      await screenshotTo(main, dir, 'card-state')
    }

    // ---- 步骤 2：app1
    const stepApp1 = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'app1')
      ensureDir(dir)
      info('步骤 app1：请求加法计算器应用')
      const { outcomeBase, threadText } = await sendAndAwaitTurn(main, MESSAGES.app1, dir, { instanceDir: pointer.instanceDir })
      const summaries = await readAppCardSummariesStable(main)
      app1Id = summaries.at(-1)?.appId ?? null
      const classified = summaries.at(-1)?.buttons ?? []
      const labelMatch = {
        open: classified.find((b) => b.matched === 'open')?.text ?? null,
        saveDevice: classified.find((b) => b.matched === 'saveDevice')?.text ?? null,
        saveSpace: classified.find((b) => b.matched === 'saveSpace')?.text ?? null,
        showInPane: classified.find((b) => b.matched === 'showInPane')?.text ?? null,
      }
      // APPNAME-01「全界面无画布」的对话页读数：应用卡片在屏时扫主窗格文字与
      // aria-label/title/placeholder 属性（剔除用户自己的消息气泡），只匹配中文「画布」。
      const chatCanvas = await readCanvasWordFacts(main)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'app1',
        passed: outcomeBase.passed && Boolean(app1Id),
        code: outcomeBase.code ?? (app1Id ? undefined : 'APP_CARD_NOT_FOUND'),
        app_id: app1Id,
        title: summaries.at(-1)?.title ?? null,
        in_pane: summaries.at(-1)?.inPane ?? false,
        button_labels: classified,
        label_match: labelMatch,
        label_match_is_new_ui: {
          open: labelMatch.open ? labelMatch.open.includes(NEW_UI_LABELS.open) : null,
          saveDevice: labelMatch.saveDevice ? labelMatch.saveDevice.includes(NEW_UI_LABELS.saveDevice) : null,
          saveSpace: labelMatch.saveSpace ? labelMatch.saveSpace.includes(NEW_UI_LABELS.saveSpace) : null,
        },
        chat_canvas: chatCanvas,
        // N16：会话尾窗随步骤结果入档（summary 与 result.json 同形状）。
        thread_text_tail: threadText.slice(-1500),
      }
      finishStep('app1', outcome)
      writePrivateJson(join(dir, 'result.json'), outcome)
      await screenshotTo(main, dir, 'app1-card')
      // 附着应用目标截一张应用本体的图（webview 覆盖区在主窗口截图里是空白）。
      if (app1Id) {
        const attached = await attachAppTarget(cdp, app1Id).catch(() => null)
        if (attached) {
          try {
            await screenshot(attached.session, join(dir, 'app1-webview.png'))
          } catch { /* 截不了就跳过 */ }
        }
      }
    }

    // ---- 步骤 3：app2
    const stepApp2 = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'app2')
      ensureDir(dir)
      info('步骤 app2：请求摄氏转华氏换算器应用')
      const { outcomeBase, threadText } = await sendAndAwaitTurn(main, MESSAGES.app2, dir, { instanceDir: pointer.instanceDir })
      const summaries = await readAppCardSummariesStable(main)
      app2Id = summaries.at(-1)?.appId ?? null
      const distinct = Boolean(app1Id && app2Id && app1Id !== app2Id)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'app2',
        passed: outcomeBase.passed && distinct,
        code: outcomeBase.code ?? (distinct ? undefined : 'APP2_NOT_DISTINCT'),
        app_id: app2Id,
        title: summaries.at(-1)?.title ?? null,
        distinct_from_app1: distinct,
        all_app_ids: summaries.map((card) => card.appId),
        // N16：会话尾窗随步骤结果入档（summary 与 result.json 同形状）。
        thread_text_tail: threadText.slice(-1500),
      }
      finishStep('app2', outcome)
      writePrivateJson(join(dir, 'result.json'), outcome)
      await screenshotTo(main, dir, 'app2-card')
    }

    // ---- 步骤 4：share-q
    const stepShareQ = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'share-q')
      ensureDir(dir)
      info('步骤 share-q：问同事能不能用、怎么分享')
      const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.shareQ, dir, { instanceDir: pointer.instanceDir })
      // H1：只在「本轮新增的回答」里找关键字与正向证据；本轮文字为空就记 0 字——
      // 不回退到整条会话尾窗（那里有用户自己的提问，空回答会被误判成有回答）。
      const answer = reading.lastTurnText
      const keywords: Record<string, boolean> = {}
      for (const word of LABELS.shareKeywords) keywords[word] = answer.includes(word)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'share-q',
        passed: outcomeBase.passed,
        code: outcomeBase.code ?? (answer.trim().length === 0 ? 'NO_REPLY_TEXT' : undefined),
        new_answer_chars: answer.trim().length,
        keywords,
        mentions_own_apps: LABELS.shareOwnApps.test(answer),
        mentions_space_apps: LABELS.shareSpaceApps.test(answer),
        mentions_save_or_publish: LABELS.shareSaveOrPublish.test(answer),
        // 软判定（APPSKILL-06）给读者带的回答摘录（≤600 字）。
        answer_excerpt: answer.trim().slice(0, 600),
        // N16：会话尾窗随步骤结果入档（summary 与 result.json 同形状）。
        thread_text_tail: threadText.slice(-1500),
      }
      finishStep('share-q', outcome)
      writePrivateJson(join(dir, 'result.json'), { ...outcome, answer: answer.slice(-4000) })
    }

    // ---- 步骤 5：big-table
    const stepBigTable = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'big-table')
      ensureDir(dir)
      info('步骤 big-table：25 行表格（datatable 块 vs 新应用）')
      const { outcomeBase, reading, threadText, before } = await sendAndAwaitTurn(main, MESSAGES.bigTable, dir, { instanceDir: pointer.instanceDir })
      const afterSummaries = await readAppCardSummariesStable(main)
      // N7：表格与新应用都只数「本轮新增」的——上一轮的 datatable 块/应用也算数的话，
      // 没干活的轮次会被误判通过。
      const beforeIds = new Set(before.webviews.flatMap((w) => (w.appId ? [w.appId] : [])))
      const newApps = afterSummaries.filter((card) => card.appId && !beforeIds.has(card.appId))
      const datatableTotal = reading.datatableBlocks.length
      const datatableNew = Math.max(0, datatableTotal - before.datatableBlocks.length)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'big-table',
        passed: outcomeBase.passed,
        datatable_blocks: datatableNew,
        datatable_blocks_total: datatableTotal,
        datatable_preview: reading.datatableBlocks.slice(0, 3),
        new_apps: newApps.map((card) => card.appId),
        app_ids_before: [...beforeIds],
        app_ids_after: afterSummaries.map((card) => card.appId),
        // N16：会话尾窗随步骤结果入档（summary 与 result.json 同形状）。
        thread_text_tail: threadText.slice(-2000),
      }
      finishStep('big-table', outcome)
      writePrivateJson(join(dir, 'result.json'), outcome)
      await screenshotTo(main, dir, 'big-table-state')
    }

    // ---- 步骤 6：card-click
    const stepCardClick = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'card-click')
      ensureDir(dir)
      info('步骤 card-click：滚回第一张卡片点第一个按钮')
      const cardResult = steps.card
      const buttonText = (cardResult?.buttons as string[] | undefined)?.[0] ?? null
      if (!buttonText) {
        finishStep('card-click', { name: 'card-click', passed: false, code: 'CARD_NOT_FOUND', schema_version: STEP_SCHEMA_VERSION, note: '步骤 1 没有可点的卡片按钮，本步不再消耗真实模型轮次' })
        writePrivateJson(join(dir, 'result.json'), steps['card-click'])
        return
      }
      const beforeReading = await readThread(main)
      const clickStartedAt = Date.now()
      // clickTextButton 的参数是正则源；按钮全文（可能带 emoji 前缀）转义后整串锚定——
      // 不锚定会命中排在它前面、文字包含全部按钮名的卡片标题区。
      const clicked = await clickTextButton(main, `^${buttonText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
      if (!clicked) {
        finishStep('card-click', { name: 'card-click', passed: false, code: 'BUTTON_NOT_CLICKABLE', schema_version: STEP_SCHEMA_VERSION, button: buttonText })
        writePrivateJson(join(dir, 'result.json'), steps['card-click'])
        return
      }
      await sleep(1500)
      const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
      const afterReading = turn.reading
      const promptText = clicked.title || buttonText
      const clickSessionId = await currentSessionId(main)
      // 通过要件（正向证据）：点击必须自己把提示词发出去——autoSend = 用户消息计数增加，
      // 且旅程全程没有代发（产品侧行为缺陷时如实判 failed，留诊断信息，绝不代发）。
      const autoSend = afterReading.userMessages > beforeReading.userMessages
      // 点击没发送时记录输入框残留（composer_after_click），供人工诊断 fill-input 语义。
      const composerAfterClick = autoSend ? undefined : (await composerText(main)).trim().slice(0, 300)
      if (!autoSend) await screenshotTo(main, dir, 'card-click-not-sent')
      // N2：新消息头要与被点按钮的提示词一致；旧兜底拿按钮文字去扫全部气泡头（旧消息也算），恒为真。
      const lastHeadMatches = autoSend && afterReading.lastTurnUserText.includes(promptText.slice(0, 10))
      const failed = turnFailed(afterReading, { sawRunning: turn.sawRunning, before: beforeReading })
      // N15：card-click 轮同样做环境信号汇总，并按统一口径判定（命中信号且本回合没有
      // 真实助手回答才算环境受阻；被容错的接口 500 出现在健康回合里不拦）。
      // R3：按钮提示词是卡片请求原文的子串（特征词会命中所有回合），归属改按时间窗：
      // 只认本次点击（clickStartedAt）之后落盘的记录，不让早前回合的错误/回答串到本轮。
      const { signals: clickEnvSignals, realReply: clickRealReply } = await collectEnvSignals({
        instanceDir: pointer.instanceDir,
        sessionId: clickSessionId,
        userNeedle: promptText.slice(0, 20),
        startedAtMs: clickStartedAt,
        chatText: afterReading.lastTurnText || afterReading.text.slice(-1500),
        afterMs: clickStartedAt,
      })
      const envBlocked = turnEnvBlocked({ signals: clickEnvSignals, realReply: clickRealReply, lastTurnText: afterReading.lastTurnText })
      // R4：聊天主窗格读数失败 → CHAT_PANE_READ_FAILED（环境码，not_run 类）。userMessages
      // 计数是全文档读数，窗格解析失败时 auto_send / last_user_head_matches 不可信，
      // 不得拿它们判产品失败码。
      const paneReadFailed = afterReading.chat_pane_ok === false
      const turnCompleted = turn.sawRunning && !turn.timedOut && !failed
      const passed = autoSend && lastHeadMatches && turnCompleted && !envBlocked && !paneReadFailed
      const outcome: StepOutcome = {
        name: 'card-click',
        passed,
        // N11：环境受阻/读数失败的码先于产品失败码（报错回合里「点击没发出去」多半是
        // 环境后果，judge 据此记 not_run 而不是 failed）。
        code: turn.timedOut ? 'TURN_TIMEOUT'
          : failed ? 'TURN_FAILED'
            : envBlocked ? ENV_BLOCKED_CODE
              : paneReadFailed ? CHAT_PANE_READ_FAILED
                : passed ? undefined
                  : !autoSend ? 'CLICK_DID_NOT_SEND'
                    : !lastHeadMatches ? 'CLICK_PROMPT_MISMATCH' : 'TURN_NOT_COMPLETED',
        button: buttonText,
        button_prompt: promptText.slice(0, 200),
        auto_send: autoSend,
        composer_after_click: composerAfterClick,
        last_user_head_matches: lastHeadMatches,
        user_messages_before: beforeReading.userMessages,
        user_messages_after: afterReading.userMessages,
        turn_completed: turnCompleted,
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
        session_id: clickSessionId,
        schema_version: STEP_SCHEMA_VERSION,
        real_assistant_reply: clickRealReply,
        chat_pane_ok: afterReading.chat_pane_ok === true,
        ...(envBlocked ? {
          env_blocked: true,
          env_evidence: clickEnvSignals.map((signal) => `${signal.source}: ${signal.evidence}`),
        } : {}),
      }
      finishStep('card-click', outcome)
      await screenshotTo(main, dir, 'card-click-end')
      writePrivateJson(join(dir, 'result.json'), outcome)
    }

    // ---- 步骤 7：named-skill（回到项目再新建一条会话）
    const stepNamedSkill = async (): Promise<void> => {
      if (abortReason) return
      const named = await runNamedSkillStep(main, converseDir, { instanceDir: pointer.instanceDir })
      finishStep('named-skill', named.outcome)
    }

    const stepList: Array<[string, () => Promise<void>]> = [
      ['card', stepCard],
      ['app1', stepApp1],
      ['app2', stepApp2],
      ['share-q', stepShareQ],
      ['big-table', stepBigTable],
      ['card-click', stepCardClick],
      ['named-skill', stepNamedSkill],
    ]
    for (const [stepName, step] of stepList) {
      if (abortReason) break
      runningStep = stepName
      await step()
    }

    summary.status = 'finished'
    summary.finished_at = new Date().toISOString()
    writeSummary()
    const failed = Object.values(steps).filter((step) => !step.passed)
    console.log(JSON.stringify({
      ok: failed.length === 0 && !abortReason,
      phase: 'converse',
      session1_id: summary.session1_id ?? null,
      session2_id: summary.session2_id ?? null,
      app_ids: summary.app_ids,
      aborted: abortReason,
      failed_steps: failed.map((step) => ({ name: step.name, code: step.code ?? null })),
      evidence_dir: converseDir,
    }))
    process.exitCode = failed.length === 0 && !abortReason ? 0 : 1
  } catch (error) {
    stepError = error
    throw error
  } finally {
    // M3：任何一步抛错也要把已完成的部分落盘（别让整轮证据消失）；
    // 异常中止时记录失败步骤名与错误信息（初始 summary 已落盘，这里总是要刷新）。
    try {
      summary.finished_at = summary.finished_at ?? new Date().toISOString()
      const steps = (summary.steps ?? {}) as Record<string, StepOutcome>
      if (stepError !== null) {
        summary.status = 'aborted'
        summary.error_step = runningStep
        summary.error_message = redactSecrets(stepError instanceof Error ? stepError.message : String(stepError)).slice(0, 400)
        summary.error_aborted = true
      } else if (summary.status !== 'finished') {
        summary.status = 'finished'
      }
      const sessions: Array<{ session_id: string | null; steps: string[] }> = []
      for (const [name, step] of Object.entries(steps)) {
        const sid = typeof step.session_id === 'string' && step.session_id ? step.session_id : null
        const last = sessions.at(-1)
        if (last && last.session_id === sid) last.steps.push(name)
        else sessions.push({ session_id: sid, steps: [name] })
      }
      summary.sessions = sessions
      const derived = deriveSessionIds(steps)
      summary.session1_id = derived.session1_id
      summary.session2_id = derived.session2_id
      summary.app_ids = [steps.app1?.app_id, steps.app2?.app_id].filter((v): v is string => typeof v === 'string' && v.length > 0)
      writePrivateJson(join(converseDir, 'summary.json'), summary)
    } catch { /* 落盘失败不掩盖原始错误 */ }
    cdp.close()
  }
}

// ------------------------------------------------------------------ evidence

/** 找大表轮：用户消息含 25 行表格提示的特征词。 */
function findBigTableTurn(turns: Array<{ userText: string; tools: Array<{ name: string; keyArgs: string }> }>): { index: number; tools: string[] } | null {
  const index = turns.findIndex((turn) => turn.userText.includes('25 行') && turn.userText.includes('苹果'))
  if (index < 0) return null
  return { index, tools: turns[index]!.tools.map((tool) => tool.name) }
}

async function cmdEvidence(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const sessionId = requireFlag(flags, 'session')
  const sessionId2 = flags.get('session2')?.trim() || null
  const runLabel = flags.get('label')?.trim() || undefined
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'evidence')
  ensureDir(outDir)

  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const result: Record<string, unknown> = {
    // N16：evidence 结果带 schema_version（旧版结果被 conclude 按 not_run 拒绝，需重跑）。
    schema_version: STEP_SCHEMA_VERSION,
    run_label: runLabel ?? null,
    session_id: sessionId,
    session2_id: sessionId2,
    repo_head: pointer.session.head,
    generated_at: new Date().toISOString(),
  }
  let status = 'not_run'
  try {
    // ---- 会话一：discovery 块 + 技能先读后建 + 大表轮
    const found = await findSessionFiles(pointer.instanceDir, sessionId)
    result.session_files = {
      polo_jsonl: found.polo_jsonl,
      session_dir: found.session_dir,
      extras: found.extras.map((extra) => ({ path: extra.path, kind: extra.kind })),
    }
    if (!found.polo_jsonl) {
      // M2：会话日志找不到是「没跑成/证据缺失」，记 not_run，不是产品失败也不是 N/A。
      result.status = 'session_log_not_found'
      status = 'session_log_not_found'
    } else {
      const parsed = parseSessionJsonl(readFileSync(found.polo_jsonl, 'utf8'))
      const turns = groupTurns(parsed.records)
      result.turn_count = turns.length
      if (turns.length === 0) {
        // 会话文件在但一条轮次都没有（只有头/坏行）：是「没跑成/证据缺失」，记
        // session_log_empty，与日志缺失同判 not_run——空日志判不出任何正向证据。
        result.status = 'session_log_empty'
        status = 'session_log_empty'
      } else {
        result.per_turn_tools = turns.map((turn) => ({
          index: turn.index,
          user_head: turn.userText.slice(0, 60),
          tools: turn.tools.map((tool) => ({ name: tool.name, key_args: tool.keyArgs, skill_read: tool.skillRead })),
          assistant_chars: turn.assistantText.length,
        }))
        // (e) 大表轮
        const bigTable = findBigTableTurn(turns)
        result.big_table_turn = bigTable
          ? {
              turn_index: bigTable.index,
              tools: bigTable.tools,
              generate_app_called: bigTable.tools.includes(GENERATE_APP_TOOL),
              render_ui_called: bigTable.tools.includes(RENDER_UI_TOOL),
            }
          : null
        // (b) 技能先读后建的位置（skillRead 标记在截断前判定，M8）
        result.skill_read = skillReadPositionFacts(turns.flatMap((turn) => turn.tools))
        // (a) 发现块（发给模型的完整上下文在 Pi 侧转录里）
        const discoveryText = await findDiscoveryBlockText(found.session_dir, found.extras)
        const discovery = analyzeDiscoveryBlock(discoveryText)
        result.skill_discovery = {
          block_found: discovery.block_found,
          lists_polo_create_app: discovery.lists_polo_create_app,
          listed_source: discovery.listed_source,
          listed_read_path: discovery.listed_read_path,
          inlines_body: discovery.inlines_body,
          entry_keys: discovery.entry_keys,
          bundled_policy_present: discovery.bundled_policy_present,
          excerpt: discovery.raw_excerpt.slice(0, 1200),
        }
        // M2：N/A 只在「发现块找到了、但里面没有这个技能」时给；块没找到 → not_run。
        result.status = discovery.block_found ? (discovery.lists_polo_create_app ? 'ok' : 'not_applicable_on_this_build') : 'not_run'
        status = String(result.status)
      }
    }

    // ---- 会话二：点名技能的首轮工具序列
    if (sessionId2) {
      const found2 = await findSessionFiles(pointer.instanceDir, sessionId2)
      if (found2.polo_jsonl) {
        const parsed2 = parseSessionJsonl(readFileSync(found2.polo_jsonl, 'utf8'))
        const turns2 = groupTurns(parsed2.records)
        const firstTurn = turns2[0] ?? null
        const tools = firstTurn ? firstTurn.tools.map((tool) => tool.name) : []
        const firstTool = firstTurn?.tools[0] ?? null
        result.named_skill_first_turn = {
          tools,
          first_tool: firstTool ? { name: firstTool.name, key_args: firstTool.keyArgs, skill_read: firstTool.skillRead } : null,
          // M8：技能读取判定优先用截断前算好的 skillRead 标记。
          skill_read_first: Boolean(firstTool && firstTool.skillRead),
          turn_count: turns2.length,
          log_found: true,
        }
      } else {
        result.named_skill_first_turn = { tools: [], skill_read_first: false, log_found: false, note: `会话 ${sessionId2} 的日志没找到` }
      }
    } else {
      // M2：没传 --session2 是「没跑」，APPSKILL-03 要记 not_run 而不是 failed。
      result.session2_analyzed = false
      result.session2_note = '没传 --session2：点名技能会话未分析（APPSKILL-03 按未跑处理）'
    }
  } catch (error) {
    // evidence 绝不因解析失败崩掉：错误如实入档，状态按没跑成处理（M2：解析错不是 N/A）。
    result.parse_error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
    result.status = 'parse_error'
    status = String(result.status)
  }
  writePrivateJson(join(outDir, 'result.json'), result)
  // M2：非 ok 状态退出非 0（N/A 是「本构建没有这个功能」的如实信号，也不算 ok）。
  console.log(JSON.stringify({ ok: status === 'ok', phase: 'evidence', status, out: join(outDir, 'result.json') }))
  process.exitCode = status === 'ok' ? 0 : 1
}

// ------------------------------------------------------------------ toggles

/** 开关行正则源（与 lib 的 readToggleRows/setToggle 的标签提取配套，只匹配标签）。 */
const INLINE_TOGGLE_SOURCE = LABELS.inlineToggle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const APP_TOGGLE_SOURCE = LABELS.appToggle.source
/**
 * H2 事实字段：回复是否向用户「抱怨」了缺失的工具或这个功能（判缺失/不可用的说法）。
 * 不匹配裸工具名——折叠轮次的活动摘要（如「先读取 create-app 技能了解 render_ui 与
 * generate_app 的选择」）会出现在轮次文字里，那不是模型向用户提缺失。
 */
const REPLY_MENTIONS_MISSING_TOOL = /没有[^。]{0,20}(工具|功能|能力)|无法[^。]{0,20}(使用|调用|创建|渲染)|不能[^。]{0,10}(创建|生成)|不支持|已(关闭|停用|禁用)/

/** 拨动到位核对（M4）：拨不动或读数没到位都按环境错误中止。 */
async function flipToggleOrAbort(main: CdpSession, source: string, want: boolean, label: string): Promise<void> {
  const flip = await setToggle(main, source, want)
  const reached = flip.row ? flip.row.checked === want : false
  if (!flip.flipped || !reached) {
    throw new LiveAdminError(
      'TOGGLE_FLIP_FAILED',
      `${label}开关没有拨到${want ? '开' : '关'}（flipped=${flip.flipped}，读数=${flip.row?.checked ?? '未知'}）；拨动不到位继续跑会把「无回退产物」误判成产品失败，按环境错误中止`,
      1,
    )
  }
}

/**
 * 关开关那一轮的工具名事实（与 cmdEvidence 同一条解析路：定位会话日志 → groupTurns →
 * 按提示词特征词找轮次 → 归一工具名序列）。取不到时 tools=null 并附 note——APPSKILL-09
 * 的「该轮没调 render_ui/generate_app」条款核不了时按 not_run 记，不猜。
 */
async function turnToolsFacts(instanceDir: string, sessionId: string | null, needles: readonly string[]): Promise<{ tools: string[] | null; note?: string }> {
  if (!sessionId) return { tools: null, note: '没取到会话 id（轮次可能没发出去）' }
  try {
    const found = await findSessionFiles(instanceDir, sessionId)
    if (!found.polo_jsonl) return { tools: null, note: `会话 ${sessionId} 的日志没找到` }
    const parsed = parseSessionJsonl(readFileSync(found.polo_jsonl, 'utf8'))
    const tools = findTurnToolsByUserText(groupTurns(parsed.records), needles)
    if (tools === null) return { tools: null, note: '日志里没有匹配本提示词的轮次' }
    return { tools }
  } catch (error) {
    return { tools: null, note: `会话日志解析失败：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}` }
  }
}

/** 回退形式事实（只记录不判过）：无回复 / generate_app / render_ui / markdown。 */
function fallbackFormOf(replyChars: number, webviewsDelta: number, cardSeen: boolean): 'generate_app' | 'markdown' | 'none' | 'render_ui' {
  if (replyChars === 0) return 'none'
  if (webviewsDelta > 0) return 'generate_app'
  if (cardSeen) return 'render_ui'
  return 'markdown'
}

/**
 * E/R9：该回合是否有真实的助手回答（与 turnToolsFacts 同一条解析路）。取不到时是 null
 * （未知）——通过闸只认会话日志口径的真实助手回答（非 synthetic、非中间态、非空、
 * stopReason 不是 error/toolUse/aborted 的助手记录），报错文字不算回答；未知也不得判
 * passed（日志读不到时 conclude 才退回聊天区口径）。
 */
async function turnRealReplyFacts(instanceDir: string, sessionId: string | null, userNeedle: string): Promise<boolean | null> {
  if (!sessionId) return null
  try {
    const found = await findSessionFiles(instanceDir, sessionId)
    if (!found.polo_jsonl) return null
    const records = [readFileSync(found.polo_jsonl, 'utf8'), ...found.extras.map((extra) => {
      try { return readFileSync(extra.path, 'utf8') } catch { return '' }
    })].flatMap((text) => parseSessionJsonl(text).records)
    return turnHasRealAssistantReply(records, userNeedle)
  } catch {
    return null
  }
}

/**
 * 关开关那轮的等待：每 ~2 秒顺带轮询 request_user_input 待答卡片（实测出现过的回退形式：
 * 模型不起应用，改拿选项问用户，轮次停在待答上）。检测到就记录卡片事实、经跳过控件关闭
 * （「暂不回答」等，绝不代选真实选项——那会真的发消息），然后提前收工，不等满 5 分钟。
 */
async function waitTurnWatchingRequestInput(main: CdpSession): Promise<{ turn: WaitTurnResult; requestInput: RequestUserInputFacts | null }> {
  let requestInput: RequestUserInputFacts | null = null
  const turn = await waitTurnEnd(main, {
    timeoutMs: TURN_TIMEOUT_MS,
    onPoll: async () => {
      if (requestInput) return
      const raw = await findRequestUserInputCard(main).catch(() => null)
      if (!raw) return
      const facts = requestUserInputFacts(raw)
      if (!facts.pending_question) return
      info(`检测到 request_user_input 待答卡片（选项=${facts.options.join('、') || '?'}，跳过控件=${facts.skip_control ?? '?'}）：记录事实并经跳过控件关闭，不代选任何选项`)
      const dismissed = await dismissRequestUserInputCard(main).catch(() => false)
      requestInput = { ...facts, dismissed }
      if (!dismissed) info('跳过控件没点上：继续等这轮（最多到 TURN_TIMEOUT），卡片事实已记录')
    },
    shouldStop: () => requestInput !== null && requestInput.dismissed === true,
  })
  return { turn, requestInput }
}

async function cmdToggles(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  const runLabel = flags.get('label')?.trim() || undefined
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'toggles')
  ensureDir(outDir)
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)

  const { cdp, main } = await connectMain(pointer.session)
  const result: Record<string, unknown> = {
    // N16：toggles 结果带 schema_version（旧版结果被 conclude 按 not_run 拒绝，需重跑）。
    schema_version: STEP_SCHEMA_VERSION,
    run_label: runLabel ?? null,
    project_id: projectId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
  }
  const persist = (): void => writePrivateJson(join(outDir, 'result.json'), result)
  // M4：SIGINT 也先把两个开关拨回 ON 再退出（尽力而为，只处理一次）。
  let sigintHandled = false
  const sigintHandler = (): void => {
    if (sigintHandled) process.exit(130)
    sigintHandled = true
    info('收到 SIGINT：先尝试把两个开关拨回 ON，然后退出（130）')
    void (async () => {
      try {
        const { main: retryMain } = await connectMain(pointer.session, 20_000)
        try {
          await openSettingsTools(retryMain)
          await setToggle(retryMain, INLINE_TOGGLE_SOURCE, true)
          await setToggle(retryMain, APP_TOGGLE_SOURCE, true)
        } finally {
          retryMain.cdp.close()
        }
      } catch { /* 尽力而为 */ }
      process.exit(130)
    })()
  }
  process.on('SIGINT', sigintHandler)
  // finally 恢复：两个开关无论如何都要回到 ON。
  const restored: Record<string, unknown> = { inline: null, app: null }
  let inlineInitial: boolean | null = null
  let appInitial: boolean | null = null
  try {
    info('打开 设置 → 工具页')
    await openSettingsTools(main)
    const rows = await readToggleRows(main)
    result.toggle_rows = rows
    const inlineRow = rows.find((row) => row.label === LABELS.inlineToggle) ?? null
    const appRow = rows.find((row) => LABELS.appToggle.test(row.label)) ?? null
    inlineInitial = inlineRow?.checked ?? null
    appInitial = appRow?.checked ?? null
    result.toggle_labels = {
      inline: inlineRow?.label ?? null,
      app: appRow?.label ?? null,
      inline_initial: inlineInitial,
      app_initial: appInitial,
    }
    result.toggle_found = Boolean(inlineRow && appRow)
    await screenshotTo(main, outDir, 'tools-page')

    if (!inlineRow || !appRow) {
      // M6：这个分支也要落盘——不写的话上一轮的 result.json 会被当成这一轮的结果。
      result.status = 'TOGGLE_ROWS_NOT_FOUND'
      result.finished_at = new Date().toISOString()
      persist()
      console.log(JSON.stringify({ ok: false, phase: 'toggles', code: 'TOGGLE_ROWS_NOT_FOUND', evidence_dir: outDir }))
      process.exitCode = 1
      return
    }

    // ---- 关内联卡片开关 → 项目 → 新会话 → 要一张三按钮卡片 → 断言没有卡片（H2 正向证据）
    {
      await openSettingsTools(main)
      await flipToggleOrAbort(main, INLINE_TOGGLE_SOURCE, false, '「交互式界面卡片」')
      info('内联卡片开关已关，进项目要卡片')
      await enterProject(main, projectId)
      await startNewSession(main)
      const inlineStartedAt = Date.now()
      const before = await readThread(main)
      await typeComposer(main, MESSAGES.togglesCard)
      await sendMessage(main)
      const { turn, requestInput } = await waitTurnWatchingRequestInput(main)
      const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
      // N1：按钮候选在聊天主窗格内找（不再是第一个滚动区=侧栏）；窗格读数失败如实记录。
      const buttonsRead = await findButtonsByTexts(main, TOGGLES_CARD_BUTTON_TEXTS)
      // 本轮文字为空就记 0 字（NO_REPLY_TEXT），不回退到整条会话尾窗——
      // 那里有用户自己的提问，空回答会被误判成有回答。
      const newReplyText = turn.reading.lastTurnText
      const newReplyChars = newReplyText.trim().length
      // 只看「内联 render_ui 卡片」（不含 webview 的卡片容器）；模型换用 generate_app
      // 生成的应用卡片走 webviews_delta 记录——那正是场景预期的「换一种可用形式」。
      const genuiDelta = turn.reading.genuiCards - before.genuiCards
      const webviewsDelta = turn.reading.webviews.length - before.webviews.length
      // 卡片认定保持保守方向（F21）：genui 容器有增量，或三个请求文字各自挑到互不相同的
      // 真实按钮（用户气泡与侧栏会话列表之外；同时包含全部请求文字的行标题不算）。
      const cardRendered = inlineCardRendered(buttonsRead.buttons, TOGGLES_CARD_BUTTON_TEXTS, genuiDelta)
      const inlineSessionId = await currentSessionId(main)
      const inlineTurnTools = await turnToolsFacts(pointer.instanceDir, inlineSessionId, APPSKILL09_TURN_NEEDLES.inline)
      // E + 统一口径：命中环境信号且本回合没有真实助手回答才算环境受阻——报错文字再长也不算
      // 回答（2026-12-12 实测：216 字报错被记 passed）；命中信号但有真实回答 → 照常判定。
      const { signals: inlineEnvSignals, realReply: inlineLogRealReply } = await collectEnvSignals({
        instanceDir: pointer.instanceDir,
        sessionId: inlineSessionId,
        userNeedle: MESSAGES.togglesCard.slice(0, 20),
        startedAtMs: inlineStartedAt,
        chatText: newReplyText,
      })
      const inlineRealReply = await turnRealReplyFacts(pointer.instanceDir, inlineSessionId, MESSAGES.togglesCard.slice(0, 20))
      const inlineEnvBlocked = turnEnvBlocked({
        signals: inlineEnvSignals,
        realReply: inlineLogRealReply ?? inlineRealReply,
        lastTurnText: newReplyText,
      })
      // N12：聊天主窗格/按钮读数失败 → 读数失败码 CHAT_PANE_READ_FAILED（∈ STEP_ENV_CODES，
      // judge 记 not_run）；本轮窗格文字不可信，不得判 passed/failed。
      const inlineReadFailed = turn.reading.chat_pane_ok === false || buttonsRead.read_ok === false
      const requestInputDetected = requestInput !== null || (inlineTurnTools.tools ?? []).some((name) => isRequestUserInputTool(name))
      // 开关关掉后这一侧不许出现的工具：render_ui / generate_app / request_user_input。
      // fallback_form 优先按会话日志里的工具调用命名（那是回退形式的直接证据）。
      const inlineForbidden = (inlineTurnTools.tools ?? []).filter((name) => name === RENDER_UI_TOOL || name === GENERATE_APP_TOOL || isRequestUserInputTool(name))
      const inlineFallbackForm = requestInputDetected ? 'request_user_input'
        : (inlineTurnTools.tools ?? []).includes(RENDER_UI_TOOL) ? 'render_ui'
          : (inlineTurnTools.tools ?? []).includes(GENERATE_APP_TOOL) ? 'generate_app'
            : fallbackFormOf(newReplyChars, webviewsDelta, cardRendered)
      result.inline_off = {
        passed: turn.sawRunning && !turn.timedOut && !failed && !inlineEnvBlocked && !inlineReadFailed && inlineRealReply === true
          && !cardRendered && newReplyChars > 0 && !requestInputDetected,
        code: turn.timedOut ? 'TURN_TIMEOUT'
          : failed ? 'TURN_FAILED'
            : inlineEnvBlocked ? ENV_BLOCKED_CODE
              : inlineReadFailed ? CHAT_PANE_READ_FAILED
                : inlineRealReply !== true ? 'REAL_REPLY_UNVERIFIED'
                  : requestInputDetected ? 'FALLBACK_REQUEST_USER_INPUT'
                    : cardRendered ? 'CARD_STILL_RENDERED'
                      : newReplyChars === 0 ? 'NO_REPLY_TEXT' : undefined,
        turn_failed: failed,
        saw_running: turn.sawRunning,
        timed_out: turn.timedOut,
        new_reply_chars: newReplyChars,
        card_rendered: cardRendered,
        buttons_found: buttonsRead.buttons.map((b) => b.text),
        buttons_picked: pickDistinctButtons(buttonsRead.buttons, TOGGLES_CARD_BUTTON_TEXTS).map((b) => b?.text ?? null),
        buttons_read_ok: buttonsRead.read_ok,
        ...(buttonsRead.read_error ? { buttons_read_error: buttonsRead.read_error } : {}),
        genui_cards_delta: genuiDelta,
        webviews_delta: webviewsDelta,
        fallback_form: inlineFallbackForm,
        tool_called_while_disabled: inlineForbidden.length > 0,
        reply_mentions_missing_tool: REPLY_MENTIONS_MISSING_TOOL.test(newReplyText),
        reply_tail: newReplyText.slice(-1200),
        request_input_card: requestInput,
        turn_tools: inlineTurnTools.tools,
        turn_tools_note: inlineTurnTools.note,
        env_blocked: inlineEnvBlocked,
        env_evidence: inlineEnvSignals.map((signal) => `${signal.source}: ${signal.evidence}`),
        real_assistant_reply: inlineRealReply,
        chat_pane_ok: turn.reading.chat_pane_ok === true,
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
        session_id: inlineSessionId,
      }
      await screenshotTo(main, outDir, 'inline-off-reply')
      await openSettingsTools(main)
      const restore = await setToggle(main, INLINE_TOGGLE_SOURCE, true)
      restored.inline = { flipped: restore.flipped, checked_after: restore.row?.checked ?? null }
      if (restore.row?.checked !== true) {
        throw new LiveAdminError('TOGGLE_RESTORE_FAILED', `「交互式界面卡片」开关没能恢复为开（读数=${restore.row?.checked ?? '未知'}）`, 1)
      }
      // N21：第一回合受阻（环境受阻/轮次失败/超时/窗格读数失败）→ 第二回合不跑：
      // 同一环境里再烧一轮计费消息只会得到同样的结果。app_off 按未跑记录并继承受阻码
      // （judge 据此把 APPSKILL-09 记 not_run/ENVIRONMENT_BLOCKED，不是 failed）。
      const inlineOff = result.inline_off as { code?: string; env_blocked?: boolean; env_evidence?: string[]; turn_failed?: boolean; timed_out?: boolean } | undefined
      const inlineBlocked = Boolean(inlineOff && (
        inlineOff.env_blocked === true
        || (typeof inlineOff.code === 'string' && STEP_ENV_CODES.has(inlineOff.code))
        || inlineOff.turn_failed === true
        || inlineOff.timed_out === true
      ))
      if (inlineBlocked) {
        const blockedCode = inlineOff!.code ?? ENV_BLOCKED_CODE
        result.app_off = {
          passed: false,
          ran: false,
          code: blockedCode,
          env_blocked: inlineOff!.env_blocked === true,
          ...(Array.isArray(inlineOff!.env_evidence) ? { env_evidence: inlineOff!.env_evidence } : {}),
          note: '第一回合（关内联卡片）受阻，第二回合（关应用开关）不跑（N21）：同一环境再发一轮只会得到同样的结果，不再烧计费轮次',
        }
        result.restored = restored
        result.status = 'aborted_env_blocked'
        result.aborted = { reason: `关内联卡片回合受阻（code=${blockedCode}），关应用开关回合按 N21 不跑`, at: new Date().toISOString() }
        result.finished_at = new Date().toISOString()
        await closeSettings(main)
        persist()
        console.log(JSON.stringify({ ok: false, phase: 'toggles', code: blockedCode, aborted: result.aborted, evidence_dir: outDir }))
        process.exitCode = 1
        return
      }
    }

    // ---- 关应用开关 → 新会话 → 要计算器应用 → 断言没有应用卡片（H2 正向证据）
    {
      await openSettingsTools(main)
      await flipToggleOrAbort(main, APP_TOGGLE_SOURCE, false, '「在对话中创建应用」')
      info('应用开关已关，进项目要应用')
      await enterProject(main, projectId)
      await startNewSession(main)
      const appStartedAt = Date.now()
      const before = await readThread(main)
      await typeComposer(main, MESSAGES.togglesApp)
      await sendMessage(main)
      const { turn, requestInput } = await waitTurnWatchingRequestInput(main)
      const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
      // H2：应用卡片读数用稳定版（卡片头部按钮在应用落地后几百毫秒才出现）。
      const summaries = await readAppCardSummariesStable(main)
      // 本轮文字为空就记 0 字（NO_REPLY_TEXT），不回退到整条会话尾窗。
      const newReplyText = turn.reading.lastTurnText
      const newReplyChars = newReplyText.trim().length
      const webviewsDelta = turn.reading.webviews.length - before.webviews.length
      const appCardAppeared = summaries.length > 0 || webviewsDelta > 0
      const replyMentionsApp = /创建应用|在对话中创建应用|画布应用|生成应用|应用功能|做应用/.test(newReplyText) ? true : /应用/.test(newReplyText) ? null : false
      const appSessionId = await currentSessionId(main)
      const appTurnTools = await turnToolsFacts(pointer.instanceDir, appSessionId, APPSKILL09_TURN_NEEDLES.app)
      // E + 统一口径：与内联卡片侧同口径（命中信号且无真实回答才算受阻）。
      const { signals: appEnvSignals, realReply: appLogRealReply } = await collectEnvSignals({
        instanceDir: pointer.instanceDir,
        sessionId: appSessionId,
        userNeedle: MESSAGES.togglesApp.slice(0, 20),
        startedAtMs: appStartedAt,
        chatText: newReplyText,
      })
      const appRealReply = await turnRealReplyFacts(pointer.instanceDir, appSessionId, MESSAGES.togglesApp.slice(0, 20))
      const appEnvBlocked = turnEnvBlocked({
        signals: appEnvSignals,
        realReply: appLogRealReply ?? appRealReply,
        lastTurnText: newReplyText,
      })
      // N12：读数失败（聊天主窗格解析不出唯一可见匹配）→ CHAT_PANE_READ_FAILED（judge 按
      // not_run 处理）；应用卡片读数没有独立的 read_ok 事实，窗格失败已足以否定本轮文字。
      const appReadFailed = turn.reading.chat_pane_ok === false
      const requestInputDetected = requestInput !== null || (appTurnTools.tools ?? []).some((name) => isRequestUserInputTool(name))
      // 开关关掉后这一侧不许出现的工具：generate_app / request_user_input（render_ui 卡片是
      // 产品允许的回退，如实记录 fallback_form，不判失败）。
      const appForbidden = (appTurnTools.tools ?? []).filter((name) => name === GENERATE_APP_TOOL || isRequestUserInputTool(name))
      const appGenuiDelta = turn.reading.genuiCards - before.genuiCards
      const appFallbackForm = requestInputDetected ? 'request_user_input'
        : (appTurnTools.tools ?? []).includes(GENERATE_APP_TOOL) ? 'generate_app'
          : newReplyChars === 0 ? 'none'
            : (appTurnTools.tools ?? []).includes(RENDER_UI_TOOL) || appGenuiDelta > 0 ? 'render_ui' : 'markdown'
      result.app_off = {
        passed: turn.sawRunning && !turn.timedOut && !failed && !appEnvBlocked && !appReadFailed && appRealReply === true
          && !appCardAppeared && newReplyChars > 0 && !requestInputDetected,
        code: turn.timedOut ? 'TURN_TIMEOUT'
          : failed ? 'TURN_FAILED'
            : appEnvBlocked ? ENV_BLOCKED_CODE
              : appReadFailed ? CHAT_PANE_READ_FAILED
                : appRealReply !== true ? 'REAL_REPLY_UNVERIFIED'
                  : requestInputDetected ? 'FALLBACK_REQUEST_USER_INPUT'
                    : appCardAppeared ? 'APP_CARD_STILL_APPEARED'
                      : newReplyChars === 0 ? 'NO_REPLY_TEXT' : undefined,
        turn_failed: failed,
        saw_running: turn.sawRunning,
        timed_out: turn.timedOut,
        new_reply_chars: newReplyChars,
        app_card_appeared: appCardAppeared,
        app_ids: summaries.map((card) => card.appId),
        webviews_delta: webviewsDelta,
        genui_cards_delta: appGenuiDelta,
        fallback_form: appFallbackForm,
        tool_called_while_disabled: appForbidden.length > 0,
        reply_mentions_app: replyMentionsApp,
        reply_mentions_missing_tool: REPLY_MENTIONS_MISSING_TOOL.test(newReplyText),
        reply_tail: newReplyText.slice(-1200),
        request_input_card: requestInput,
        turn_tools: appTurnTools.tools,
        turn_tools_note: appTurnTools.note,
        env_blocked: appEnvBlocked,
        env_evidence: appEnvSignals.map((signal) => `${signal.source}: ${signal.evidence}`),
        real_assistant_reply: appRealReply,
        chat_pane_ok: turn.reading.chat_pane_ok === true,
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
        session_id: appSessionId,
      }
      await screenshotTo(main, outDir, 'app-off-reply')
      await openSettingsTools(main)
      const restore = await setToggle(main, APP_TOGGLE_SOURCE, true)
      restored.app = { flipped: restore.flipped, checked_after: restore.row?.checked ?? null }
      if (restore.row?.checked !== true) {
        throw new LiveAdminError('TOGGLE_RESTORE_FAILED', `「在对话中创建应用」开关没能恢复为开（读数=${restore.row?.checked ?? '未知'}）`, 1)
      }
      // 收起设置面再结束：别把全局设置盖在界面上，影响后续阶段（home-scan 等）。
      await closeSettings(main)
    }

    result.restored = restored
    result.status = 'ok'
    result.finished_at = new Date().toISOString()
    persist()
    const inlineOff = result.inline_off as { passed: boolean } | undefined
    const appOff = result.app_off as { passed: boolean } | undefined
    const restoredOk = (restored.inline as { checked_after: boolean | null } | null)?.checked_after === true
      && (restored.app as { checked_after: boolean | null } | null)?.checked_after === true
    if (!restoredOk) {
      // M4：恢复不保证 = 独立退出码 3，决不静默。
      console.log(JSON.stringify({ ok: false, phase: 'toggles', code: 'TOGGLE_RESTORE_FAILED', restored, evidence_dir: outDir }))
      process.exitCode = 3
      return
    }
    const allOk = Boolean(inlineOff?.passed) && Boolean(appOff?.passed)
    console.log(JSON.stringify({ ok: allOk, phase: 'toggles', evidence_dir: outDir }))
    process.exitCode = allOk ? 0 : 1
  } catch (error) {
    // 开关状态必须恢复：异常路径也先把两个开关拨回 ON；恢复失败单独记录、独立退出码。
    let restoreFailed = false
    try {
      const { main: retryMain } = await connectMain(pointer.session, 20_000)
      try {
        await openSettingsTools(retryMain)
        const inlineRestore = await setToggle(retryMain, INLINE_TOGGLE_SOURCE, true)
        const appRestore = await setToggle(retryMain, APP_TOGGLE_SOURCE, true)
        restored.inline = { flipped: inlineRestore.flipped, checked_after: inlineRestore.row?.checked ?? null }
        restored.app = { flipped: appRestore.flipped, checked_after: appRestore.row?.checked ?? null }
      } finally {
        retryMain.cdp.close()
      }
    } catch (restoreError) {
      restoreFailed = true
      result.restore_error = redactSecrets(restoreError instanceof Error ? restoreError.message : String(restoreError)).slice(0, 300)
    }
    result.restored = restored
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    result.finished_at = new Date().toISOString()
    persist()
    if (restoreFailed) {
      console.log(JSON.stringify({ ok: false, phase: 'toggles', code: 'TOGGLES_RESTORE_FAILED', restored, evidence_dir: outDir }))
      process.exitCode = 3
    } else {
      console.log(JSON.stringify({ ok: false, phase: 'toggles', code: 'TOGGLES_ERROR', restored, evidence_dir: outDir }))
      process.exitCode = 1
    }
    return
  } finally {
    process.off('SIGINT', sigintHandler)
    cdp.close()
  }
}

// ------------------------------------------------------------------ home-scan

async function cmdHomeScan(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const runLabel = flags.get('label')?.trim() || undefined
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'home-scan')
  ensureDir(outDir)
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)

  const { cdp, main } = await connectMain(pointer.session)
  try {
    info('回首页读分区')
    await openHome(main)
    const home = await readHomeSections(main)
    await screenshotTo(main, outDir, 'home')
    info('打开 设置 → 工具页读「画布」出现事实')
    await openSettingsTools(main)
    const toolsCanvas = await evaluate<{ text_has_canvas: boolean | null; matches: string[]; read_error?: boolean }>(main, `(() => {
      const body = document.body.innerText || ''
      const matches = []
      const re = /画布/g
      let m
      while ((m = re.exec(body)) !== null && matches.length < 5) matches.push(body.slice(Math.max(0, m.index - 20), m.index + 22).replace(/\\s+/g, ' '))
      return { text_has_canvas: body.includes('画布'), matches }
    })()`).catch(() => ({ text_has_canvas: null, matches: [], read_error: true }))
    await screenshotTo(main, outDir, 'settings-tools')
    const result = {
      // N16：home-scan 结果带 schema_version（旧版结果被 conclude 按 not_run 拒绝，需重跑）。
      schema_version: STEP_SCHEMA_VERSION,
      run_label: runLabel ?? null,
      repo_head: pointer.session.head,
      generated_at: new Date().toISOString(),
      canvas_mentions: {
        home: home.body_has_canvas_word,
        home_matches: home.canvas_matches,
        settings_tools: toolsCanvas.text_has_canvas,
        settings_tools_matches: toolsCanvas.matches,
        settings_tools_read_error: toolsCanvas.read_error === true,
        note: 'APPNAME-01 要求改名后的构建首页、工具页、对话页都不出现「画布」（conclude 判定用）；工具页读失败时 settings_tools=null（judge 按 not_run 处理），改名前的旧构建预期出现，只记录',
      },
      sections: {
        // D：目录分区标题读应用分区标题（home-apps-title，实测「空间应用」）；
        // home-directory-title 是页面 h1「首页」，不是分区标题。
        directory_title: home.directory_title,
        directory_title_source: home.directory_title_source,
        page_title: home.page_title,
        my_apps: home.my_apps,
      },
    }
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: true, phase: 'home-scan', canvas_home: home.body_has_canvas_word, directory_title: home.directory_title, evidence_dir: outDir }))
    process.exitCode = 0
  } finally {
    cdp.close()
  }
}

// ------------------------------------------------------------------ restart

async function cmdRestart(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const newPort = parseCount(requireFlag(flags, 'new-port'), '--new-port', 65_535)
  const result = await restartPreserve(repoRoot, instance, instanceRoot, newPort)
  console.log(JSON.stringify({ ok: true, phase: 'restart', pid: result.pid, debug_port: result.debug_port, cdp_ws_url: result.cdp_ws_url, old_pid: result.old_pid }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ conclude

async function cmdConclude(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const { scenarioIds } = loadCases()

  const readJson = (path: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
    } catch {
      return null
    }
  }

  const summary = readJson(join(evidenceDir, 'converse', 'summary.json'))
  const evidenceResult = readJson(join(evidenceDir, 'evidence', 'result.json'))
  const toggles = readJson(join(evidenceDir, 'toggles', 'result.json'))
  const homeScan = readJson(join(evidenceDir, 'home-scan', 'result.json'))

  // 输入核对（纯函数在 lib、单测覆盖）：只收「落盘成功」的阶段，全部通过才产结论。
  // M6：各阶段 run_label 必须齐全且一致（没带 → LABEL_MISSING；混了两轮 → LABEL_MISMATCH）；
  // repo_head（实例构建头）必须一致；evidence 的会话 id 必须等于 converse summary 的；
  // evidence 不得早于 converse 结束时间。
  const presentStages = (
    [['converse', summary], ['evidence', evidenceResult], ['toggles', toggles], ['home-scan', homeScan]] as Array<[string, Record<string, unknown> | null]>
  ).filter((entry): entry is [string, Record<string, unknown>] => entry[1] !== null)
  const stageRecords = presentStages.map(([name, obj]) => ({ name, run_label: obj.run_label, repo_head: obj.repo_head }))
  for (const issue of [checkConcludeStageLabels(stageRecords), checkConcludeRepoHeads(stageRecords)]) {
    if (issue) {
      throw new LiveAdminError(
        issue.code,
        issue.message,
        1,
        issue.code === 'LABEL_MISSING' || issue.code === 'LABEL_MISMATCH'
          ? '全部阶段用同一个 --label 重跑，或把两轮证据放进不同目录。'
          : undefined,
      )
    }
  }
  if (summary && evidenceResult) {
    const idIssue = checkConcludeSessionIds({
      converse_session1_id: summary.session1_id,
      converse_session2_id: summary.session2_id,
      evidence_session_id: evidenceResult.session_id,
      evidence_session2_id: evidenceResult.session2_id,
    })
    if (idIssue) throw new LiveAdminError(idIssue.code, idIssue.message, 1, 'evidence 与 converse 必须来自同一轮运行（--session 指向 converse summary 里的会话）。')
    const freshnessIssue = checkEvidenceFreshness({
      converse_finished_at: summary.finished_at ?? summary.started_at,
      evidence_generated_at: evidenceResult.generated_at,
    })
    if (freshnessIssue) throw new LiveAdminError(freshnessIssue.code, freshnessIssue.message, 1)
  }
  // N7/N21：同一标签下过期的 toggles / home-scan 结果也要拒绝（evidence 的新鲜度之前只核了
  // 它自己）。N21：阶段没带时间戳同样拒绝（STAGE_STALE）——核对不了的新鲜度等于没有新鲜度，
  // 不得静默放行。
  if (summary) {
    const converseFinishedAt = summary.finished_at ?? summary.started_at
    for (const [stage, stageObj] of [['toggles', toggles], ['home-scan', homeScan]] as const) {
      if (!stageObj) continue
      const issue = checkStageFreshness({ stage, stage_at: stageObj.finished_at ?? stageObj.generated_at ?? stageObj.started_at ?? null, converse_finished_at: converseFinishedAt })
      if (issue) throw new LiveAdminError(issue.code, issue.message, 1, '同一标签下的阶段结果必须来自同一轮运行；把上一轮的 toggles/home-scan 挪走后重跑 conclude，或用同一 --label 重跑过期阶段。')
    }
  }
  const stageLabels: Array<[string, string]> = presentStages
    .map(([name, obj]): [string, string] | null => (typeof obj.run_label === 'string' && obj.run_label.trim().length > 0 ? [name, obj.run_label.trim()] : null))
    .filter((entry): entry is [string, string] => entry !== null)
  const distinctLabels = new Set(stageLabels.map(([, label]) => label))

  // N16/N17：四阶段落盘 JSON 的只读投影（纯函数在 lib、单测把现场 result.json 原样重放进
  // 它）：schema_version 旧版阶段名单（legacy_stages）与步骤级环境字段透传都在那里收口。
  const inputs = projectConcludeInputs({ summary, evidence: evidenceResult, toggles, homeScan })

  const conclusions = mapConclusions(scenarioIds, inputs)
  const out = {
    // N16：结论文件本身也升到 2（env/legacy 语义是本版引入的）。
    schema_version: STEP_SCHEMA_VERSION,
    source_card: 'POO-339',
    run_label: distinctLabels.size === 1 ? [...distinctLabels][0] : null,
    generated_at: new Date().toISOString(),
    statuses: Object.fromEntries(Object.values(conclusions).map((c) => [c.status, 0])) as Record<string, number>,
    conclusions,
  }
  for (const conclusion of Object.values(conclusions)) {
    out.statuses[conclusion.status] = (out.statuses[conclusion.status] ?? 0) + 1
  }
  const outFile = join(evidenceDir, 'ui-conclusions.json')
  writePrivateJson(outFile, out)
  console.log(JSON.stringify({ ok: true, phase: 'conclude', out: outFile, statuses: out.statuses, scenario_total: scenarioIds.length }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ CLI 入口

/**
 * 闸门：六个子命令的导出表。CLI 加载冒烟单测 import 本模块后断言这六个导出齐全
 * （六个子命令可加载）；测试环境里 import.meta.main 为 false，main 不会执行、不会连接任何实例。
 */
export const subcommands: Record<string, (argv: string[]) => Promise<void>> = {
  converse: cmdConverse,
  evidence: cmdEvidence,
  toggles: cmdToggles,
  'home-scan': cmdHomeScan,
  restart: cmdRestart,
  conclude: cmdConclude,
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  try {
    if (subcommand === 'converse') await cmdConverse(argv.slice(1))
    else if (subcommand === 'evidence') await cmdEvidence(argv.slice(1))
    else if (subcommand === 'toggles') await cmdToggles(argv.slice(1))
    else if (subcommand === 'home-scan') await cmdHomeScan(argv.slice(1))
    else if (subcommand === 'restart') await cmdRestart(argv.slice(1))
    else if (subcommand === 'conclude') await cmdConclude(argv.slice(1))
    else {
      throw new LiveAdminError(
        'USAGE_ERROR',
        `未知子命令：${subcommand || '(缺)'}`,
        2,
        '用法：bun apps-refactor.ts <converse|evidence|toggles|home-scan|restart|conclude> [参数]（见 README.md）',
      )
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
