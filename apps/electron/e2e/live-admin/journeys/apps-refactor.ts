// POO-339 画布应用与生成式界面卡片重构集中验收 — 旅程 CLI（真实项目会话）。
// 子命令：
//   converse   进项目 → 新建会话 → 逐条发消息（每轮 5 分钟上限），记录卡片/应用/分享回答/大表/按钮回发/点名技能；
//              每步结束即落盘 summary（M3），超时或连续失败熔断后续计费步骤；开跑前核对两个开关为开（M4）
//   evidence   从实例目录里定位会话日志，解析每轮工具调用与技能发现块（模型侧事实，不发消息）；
//              状态不是 ok 一律退出非 0（M2）；N/A 只在「发现块找到了但没列出这个技能」时给
//   toggles    设置→工具页记录开关行标签；分别关两个开关发消息核对回退（正向证据，H2）；
//              拨动不到位按环境错误中止、恢复失败独立退出码 3、SIGINT 先恢复（M4）
//   home-scan  只读首页和设置工具页，记录「画布」出现事实与应用分区标题（home-apps-title=「空间应用」）
//   restart    保留实例目录和登录态重启；先预检端口空闲、再从本次 stderr 确认 DevTools 归属（H4）
//   conclude   按 cases/apps-refactor.json 汇总 33 个场景的结论；各阶段 run_label 不一致直接报错（M6）
//
// 只引用 ../cdp.ts、../launch.ts 与本目录 apps-refactor-lib.ts；不改任何产品代码。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets、文件 0600；
// 证据目录必须在工作树之外；真实模型调用每轮只发一次、失败不重试（记 TURN_FAILED 诊断转写）。

import { readFileSync } from 'node:fs'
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
  LABELS,
  LOG_PREFIX,
  STAGING_HOSTNAME,
  TURN_TIMEOUT_MS,
  analyzeDiscoveryBlock,
  attachAppTarget,
  clickTextButton,
  closeSettings,
  composerText,
  connectMain,
  currentSessionId,
  defaultRepoRoot,
  enterProject,
  ensureDir,
  findButtonsByTexts,
  findDiscoveryBlockText,
  findSessionFiles,
  groupTurns,
  mapConclusions,
  openHome,
  openSettingsTools,
  parseSessionJsonl,
  pickDistinctButtons,
  readAppCardSummariesStable,
  readHomeSections,
  readSessionPointer,
  readThread,
  readThreadText,
  readToggleRows,
  restartPreserve,
  screenshotTo,
  sendMessage,
  setToggle,
  skillReadPositionFacts,
  startNewSession,
  turnFailed,
  typeComposer,
  validateAppsRefactorCases,
  waitTurnEnd,
  writePrivateJson,
  type ConcludeInputs,
  type ThreadReading,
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

/** 卡片步的三个按钮（Plan 第 1 步指定文案）。 */
const CARD_BUTTON_TEXTS = ['写周报', '整理笔记', '休息一下'] as const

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

/** 发一条消息并等这轮结束（每轮只发一次；失败记 TURN_FAILED 不重试）。 */
async function sendAndAwaitTurn(
  main: CdpSession,
  message: string,
  stepDir: string,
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
  const outcomeBase: StepOutcome = {
    name: '',
    passed: !turn.timedOut && !failed,
    code: turn.timedOut ? 'TURN_TIMEOUT' : failed ? 'TURN_FAILED' : undefined,
    elapsed_seconds: elapsedSeconds,
    saw_running: turn.sawRunning,
    timed_out: turn.timedOut,
    service_error: /Service Error|temporarily unavailable/i.test(`${turn.reading.lastTurnText}\n${turn.reading.text}`.slice(-2000)),
    session_id: await currentSessionId(main),
  }
  return { outcomeBase, reading: turn.reading, threadText, before }
}

/** 步骤 7 本体（converse 全跑与 --only 补跑共用）：新会话点名 polo-create-app 发一轮。 */
async function runNamedSkillStep(main: CdpSession, converseDir: string): Promise<{ outcome: StepOutcome }> {
  const dir = join(converseDir, 'named-skill')
  ensureDir(dir)
  info('步骤 named-skill：新会话点名 polo-create-app（本构建技能缺席属预期，如实记录）')
  await startNewSession(main)
  const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.namedSkill, dir)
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
    webviews: reading.webviews.map((w) => w.appId),
    note: '「点名技能先读它再执行别的工具」的判定来自 evidence 阶段的会话日志，不在这里判',
  }
  writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-1500) })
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

  const { cdp, main } = await connectMain(pointer.session)
  const summary: Record<string, unknown> = {
    schema_version: 1,
    run_label: runLabel ?? null,
    project_id: projectId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    sessions: [] as Array<{ session_id: string | null; steps: string[] }>,
    app_ids: [] as string[],
    steps: {} as Record<string, StepOutcome>,
  }
  // --only named-skill：只补跑点名技能这一步（进项目 → 新建会话 → 发点名消息），
  // 不消耗其余步骤的真实模型轮次；结果合并进已有 summary。
  if (onlySteps.length === 1 && onlySteps[0] === 'named-skill') {
    try {
      info(`进入项目 ${projectId}（--only named-skill 补跑）`)
      await enterProject(main, projectId)
      const result = await runNamedSkillStep(main, converseDir)
      let previous: Record<string, unknown> = {}
      try { previous = JSON.parse(readFileSync(join(converseDir, 'summary.json'), 'utf8')) as Record<string, unknown> } catch { /* 没有就只有本步 */ }
      const previousSteps = (previous.steps ?? {}) as Record<string, StepOutcome>
      previousSteps['named-skill'] = result.outcome
      previous.steps = previousSteps
      previous.session2_id = result.outcome.session_id ?? null
      const sessions: Array<{ session_id: string | null; steps: string[] }> = []
      for (const [name, step] of Object.entries(previousSteps)) {
        const sid = typeof step.session_id === 'string' && step.session_id ? step.session_id : null
        const last = sessions.at(-1)
        if (last && last.session_id === sid) last.steps.push(name)
        else sessions.push({ session_id: sid, steps: [name] })
      }
      previous.sessions = sessions
      previous.run_label = runLabel ?? previous.run_label ?? null
      previous.resumed_at = new Date().toISOString()
      writePrivateJson(join(converseDir, 'summary.json'), previous)
      console.log(JSON.stringify({ ok: result.outcome.passed, phase: 'converse', only: 'named-skill', session2_id: result.outcome.session_id ?? null, evidence_dir: converseDir }))
      process.exitCode = result.outcome.passed ? 0 : 1
      return
    } finally {
      cdp.close()
    }
  }
  let stepError: unknown = null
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
      // A：会话 id 在首条消息发出后才出现在路由里，所以从「发过的步骤」里取，
      // 不在新建会话时取（那时是 null）。
      summary.session1_id = sessions[0]?.session_id ?? null
      const lastSessionId = sessions.at(-1)?.session_id ?? null
      summary.session2_id = sessions.length > 1 ? lastSessionId : null
      summary.app_ids = [steps.app1?.app_id, steps.app2?.app_id].filter((v): v is string => typeof v === 'string' && v.length > 0)
      summary.steps = steps
      if (abortReason) summary.aborted = { reason: abortReason, at: new Date().toISOString() }
      writePrivateJson(join(converseDir, 'summary.json'), summary)
    }

    /** 每步结束调：落盘一次；轮次超时或连续两步未过 → 熔断后续计费步骤（M3）。 */
    const finishStep = (name: string, outcome: StepOutcome): void => {
      steps[name] = outcome
      if (outcome.passed) consecutiveFailures = 0
      else consecutiveFailures += 1
      if (outcome.timed_out === true || outcome.code === 'TURN_TIMEOUT') {
        abortReason = `步骤 ${name} 轮次超时（TURN_TIMEOUT），熔断后续计费步骤`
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
      const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.card, dir)
      const buttons = await findButtonsByTexts(main, CARD_BUTTON_TEXTS)
      // 每个请求文字挑一个最具体的按钮，且三个按钮互不相同（模型实测会给按钮加 emoji 前缀，
      // 用包含匹配；旧精确相等把「📝 写周报」漏判成没渲染卡片）。
      const picked = pickDistinctButtons(buttons, CARD_BUTTON_TEXTS)
      const chosen = picked.filter((b): b is NonNullable<typeof b> => b !== null)
      const passed = outcomeBase.passed && picked.every((b) => b !== null)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'card',
        passed,
        code: passed ? undefined : (outcomeBase.code ?? 'CARD_BUTTONS_NOT_FOUND'),
        // 按请求顺序的三个按钮；步骤 6 点的就是 buttons[0]。
        buttons: chosen.map((b) => b.text),
        button_details: buttons,
        card_test_ids: buttons.flatMap((b) => b.ancestors.filter((a) => a.startsWith('testid=') || a.startsWith('block='))),
        genui_cards: reading.genuiCards,
      }
      finishStep('card', outcome)
      writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-1500) })
      await screenshotTo(main, dir, 'card-state')
    }

    // ---- 步骤 2：app1
    const stepApp1 = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'app1')
      ensureDir(dir)
      info('步骤 app1：请求加法计算器应用')
      const { outcomeBase, threadText } = await sendAndAwaitTurn(main, MESSAGES.app1, dir)
      const summaries = await readAppCardSummariesStable(main)
      app1Id = summaries.at(-1)?.appId ?? null
      const classified = summaries.at(-1)?.buttons ?? []
      const labelMatch = {
        open: classified.find((b) => b.matched === 'open')?.text ?? null,
        saveDevice: classified.find((b) => b.matched === 'saveDevice')?.text ?? null,
        saveSpace: classified.find((b) => b.matched === 'saveSpace')?.text ?? null,
        showInPane: classified.find((b) => b.matched === 'showInPane')?.text ?? null,
      }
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
          open: labelMatch.open ? /在右侧打开/.test(labelMatch.open) : null,
          saveDevice: labelMatch.saveDevice ? /保存到本机/.test(labelMatch.saveDevice) : null,
          saveSpace: labelMatch.saveSpace ? /保存到空间/.test(labelMatch.saveSpace) : null,
        },
      }
      finishStep('app1', outcome)
      writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-1500) })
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
      const { outcomeBase, threadText } = await sendAndAwaitTurn(main, MESSAGES.app2, dir)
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
      }
      finishStep('app2', outcome)
      writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-1500) })
      await screenshotTo(main, dir, 'app2-card')
    }

    // ---- 步骤 4：share-q
    const stepShareQ = async (): Promise<void> => {
      if (abortReason) return
      const dir = join(converseDir, 'share-q')
      ensureDir(dir)
      info('步骤 share-q：问同事能不能用、怎么分享')
      const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.shareQ, dir)
      // H1：只在「本轮新增的回答」里找关键字与正向证据，不用整条会话的尾窗
      // （上一轮的残留文字也能命中关键字）。
      const answer = reading.lastTurnText.trim().length > 0 ? reading.lastTurnText : threadText.slice(-4000)
      const keywords: Record<string, boolean> = {}
      for (const word of LABELS.shareKeywords) keywords[word] = answer.includes(word)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'share-q',
        passed: outcomeBase.passed,
        new_answer_chars: answer.trim().length,
        keywords,
        mentions_own_apps: LABELS.shareOwnApps.test(answer),
        mentions_space_apps: LABELS.shareSpaceApps.test(answer),
        mentions_save_or_publish: LABELS.shareSaveOrPublish.test(answer),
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
      const { outcomeBase, reading, threadText, before } = await sendAndAwaitTurn(main, MESSAGES.bigTable, dir)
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
      }
      finishStep('big-table', outcome)
      writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-2000) })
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
        finishStep('card-click', { name: 'card-click', passed: false, code: 'CARD_NOT_FOUND', note: '步骤 1 没有可点的卡片按钮，本步不再消耗真实模型轮次' })
        writePrivateJson(join(dir, 'result.json'), steps['card-click'])
        return
      }
      const beforeReading = await readThread(main)
      // clickTextButton 的参数是正则源；按钮全文（可能带 emoji 前缀）转义后整串锚定——
      // 不锚定会命中排在它前面、文字包含全部按钮名的卡片标题区。
      const clicked = await clickTextButton(main, `^${buttonText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
      if (!clicked) {
        finishStep('card-click', { name: 'card-click', passed: false, code: 'BUTTON_NOT_CLICKABLE', button: buttonText })
        writePrivateJson(join(dir, 'result.json'), steps['card-click'])
        return
      }
      await sleep(1500)
      let turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
      let afterReading = turn.reading
      const promptText = clicked.title || buttonText
      let autoSend = afterReading.userMessages > beforeReading.userMessages
      let fillNotSend = false
      if (!autoSend) {
        // fill-input 语义的按钮：文字进了输入框但没有自动发送（旧构建模型常见选择）。
        const composerNow = await composerText(main)
        if (composerNow.includes(promptText.slice(0, 12)) || composerNow.trim().length > 0) {
          fillNotSend = true
          info('卡片按钮是 fill-input 语义：文字已进输入框，旅程代为发送以走完回路')
          await screenshotTo(main, dir, 'card-click-filled')
          await sendMessage(main)
          turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
          afterReading = turn.reading
          autoSend = afterReading.userMessages > beforeReading.userMessages
        }
      }
      // N2：新消息判定只看用户消息计数有没有增加；旧兜底拿按钮文字去扫全部气泡头
      // （旧消息也算），恒为真。
      const newMessageAppeared = afterReading.userMessages > beforeReading.userMessages
      const lastHeadMatches = newMessageAppeared && afterReading.lastTurnUserText.includes(promptText.slice(0, 10))
      const failed = turnFailed(afterReading, { sawRunning: turn.sawRunning, before: beforeReading })
      const turnCompleted = turn.sawRunning && !turn.timedOut && !failed
      const outcome: StepOutcome = {
        name: 'card-click',
        passed: newMessageAppeared && turnCompleted,
        code: turn.timedOut ? 'TURN_TIMEOUT' : failed ? 'TURN_FAILED' : newMessageAppeared && turnCompleted ? undefined : 'CLICKED_MESSAGE_NOT_SENT',
        button: buttonText,
        button_prompt: promptText.slice(0, 200),
        auto_send: autoSend,
        fill_not_send: fillNotSend,
        last_user_head_matches: lastHeadMatches,
        user_messages_before: beforeReading.userMessages,
        user_messages_after: afterReading.userMessages,
        turn_completed: turnCompleted,
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
        session_id: await currentSessionId(main),
      }
      finishStep('card-click', outcome)
      await screenshotTo(main, dir, 'card-click-end')
      writePrivateJson(join(dir, 'result.json'), outcome)
    }

    // ---- 步骤 7：named-skill（回到项目再新建一条会话）
    const stepNamedSkill = async (): Promise<void> => {
      if (abortReason) return
      const named = await runNamedSkillStep(main, converseDir)
      finishStep('named-skill', named.outcome)
    }

    for (const step of [stepCard, stepApp1, stepApp2, stepShareQ, stepBigTable, stepCardClick, stepNamedSkill]) {
      if (abortReason) break
      await step()
    }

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
    // M3：任何一步抛错也要把已完成的部分落盘（别让整轮证据消失）。
    try {
      summary.finished_at = summary.finished_at ?? new Date().toISOString()
      if (stepError !== null) summary.error_aborted = true
      const steps = (summary.steps ?? {}) as Record<string, StepOutcome>
      if (Object.keys(steps).length > 0) {
        const sessions: Array<{ session_id: string | null; steps: string[] }> = []
        for (const [name, step] of Object.entries(steps)) {
          const sid = typeof step.session_id === 'string' && step.session_id ? step.session_id : null
          const last = sessions.at(-1)
          if (last && last.session_id === sid) last.steps.push(name)
          else sessions.push({ session_id: sid, steps: [name] })
        }
        summary.sessions = sessions
        summary.session1_id = sessions[0]?.session_id ?? null
        summary.session2_id = sessions.length > 1 ? sessions.at(-1)?.session_id ?? null : null
        summary.app_ids = [steps.app1?.app_id, steps.app2?.app_id].filter((v): v is string => typeof v === 'string' && v.length > 0)
        writePrivateJson(join(converseDir, 'summary.json'), summary)
      }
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
    schema_version: 1,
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
            generate_app_called: bigTable.tools.includes('generate_app'),
            render_ui_called: bigTable.tools.includes('render_ui'),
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
    schema_version: 1,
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
      const before = await readThread(main)
      await typeComposer(main, MESSAGES.togglesCard)
      await sendMessage(main)
      const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
      const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
      const buttons = await findButtonsByTexts(main, ['喝水', '散步', '伸展'])
      const newReplyText = turn.reading.lastTurnText.trim().length > 0 ? turn.reading.lastTurnText : (await readThreadText(main)).slice(-1200)
      const newReplyChars = newReplyText.trim().length
      // 只看「内联 render_ui 卡片」（不含 webview 的卡片容器）；模型换用 generate_app
      // 生成的应用卡片走 webviews_delta 记录——那正是场景预期的「换一种可用形式」。
      const genuiDelta = turn.reading.genuiCards - before.genuiCards
      const webviewsDelta = turn.reading.webviews.length - before.webviews.length
      const cardRendered = buttons.length > 0 || genuiDelta > 0
      result.inline_off = {
        passed: turn.sawRunning && !turn.timedOut && !failed && !cardRendered && newReplyChars > 0,
        code: turn.timedOut ? 'TURN_TIMEOUT'
          : failed ? 'TURN_FAILED'
            : cardRendered ? 'CARD_STILL_RENDERED'
              : newReplyChars === 0 ? 'NO_REPLY_TEXT' : undefined,
        turn_failed: failed,
        saw_running: turn.sawRunning,
        timed_out: turn.timedOut,
        new_reply_chars: newReplyChars,
        card_rendered: cardRendered,
        buttons_found: buttons.map((b) => b.text),
        genui_cards_delta: genuiDelta,
        webviews_delta: webviewsDelta,
        fallback_form: !cardRendered && webviewsDelta > 0 ? 'generate_app' : null,
        reply_mentions_missing_tool: REPLY_MENTIONS_MISSING_TOOL.test(newReplyText),
        reply_tail: newReplyText.slice(-1200),
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
        session_id: await currentSessionId(main),
      }
      await screenshotTo(main, outDir, 'inline-off-reply')
      await openSettingsTools(main)
      const restore = await setToggle(main, INLINE_TOGGLE_SOURCE, true)
      restored.inline = { flipped: restore.flipped, checked_after: restore.row?.checked ?? null }
      if (restore.row?.checked !== true) {
        throw new LiveAdminError('TOGGLE_RESTORE_FAILED', `「交互式界面卡片」开关没能恢复为开（读数=${restore.row?.checked ?? '未知'}）`, 1)
      }
    }

    // ---- 关应用开关 → 新会话 → 要计算器应用 → 断言没有应用卡片（H2 正向证据）
    {
      await openSettingsTools(main)
      await flipToggleOrAbort(main, APP_TOGGLE_SOURCE, false, '「在对话中创建应用」')
      info('应用开关已关，进项目要应用')
      await enterProject(main, projectId)
      await startNewSession(main)
      const before = await readThread(main)
      await typeComposer(main, MESSAGES.togglesApp)
      await sendMessage(main)
      const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
      const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
      // H2：应用卡片读数用稳定版（卡片头部按钮在应用落地后几百毫秒才出现）。
      const summaries = await readAppCardSummariesStable(main)
      const newReplyText = turn.reading.lastTurnText.trim().length > 0 ? turn.reading.lastTurnText : (await readThreadText(main)).slice(-1200)
      const newReplyChars = newReplyText.trim().length
      const appCardAppeared = summaries.length > 0 || (turn.reading.webviews.length - before.webviews.length) > 0
      const replyMentionsApp = /创建应用|在对话中创建应用|画布应用|生成应用|应用功能|做应用/.test(newReplyText) ? true : /应用/.test(newReplyText) ? null : false
      result.app_off = {
        passed: turn.sawRunning && !turn.timedOut && !failed && !appCardAppeared && newReplyChars > 0,
        code: turn.timedOut ? 'TURN_TIMEOUT'
          : failed ? 'TURN_FAILED'
            : appCardAppeared ? 'APP_CARD_STILL_APPEARED'
              : newReplyChars === 0 ? 'NO_REPLY_TEXT' : undefined,
        turn_failed: failed,
        saw_running: turn.sawRunning,
        timed_out: turn.timedOut,
        new_reply_chars: newReplyChars,
        app_card_appeared: appCardAppeared,
        app_ids: summaries.map((card) => card.appId),
        webviews_delta: turn.reading.webviews.length - before.webviews.length,
        reply_mentions_app: replyMentionsApp,
        reply_mentions_missing_tool: REPLY_MENTIONS_MISSING_TOOL.test(newReplyText),
        reply_tail: newReplyText.slice(-1200),
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
        session_id: await currentSessionId(main),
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
    const toolsCanvas = await evaluate<{ text_has_canvas: boolean; matches: string[] }>(main, `(() => {
      const body = document.body.innerText || ''
      const matches = []
      const re = /画布/g
      let m
      while ((m = re.exec(body)) !== null && matches.length < 5) matches.push(body.slice(Math.max(0, m.index - 20), m.index + 22).replace(/\\s+/g, ' '))
      return { text_has_canvas: body.includes('画布'), matches }
    })()`).catch(() => ({ text_has_canvas: false, matches: [] }))
    await screenshotTo(main, outDir, 'settings-tools')
    const result = {
      schema_version: 1,
      run_label: runLabel ?? null,
      repo_head: pointer.session.head,
      generated_at: new Date().toISOString(),
      canvas_mentions: {
        home: home.body_has_canvas_word,
        home_matches: home.canvas_matches,
        settings_tools: toolsCanvas.text_has_canvas,
        settings_tools_matches: toolsCanvas.matches,
        note: 'APPNAME-01 要求改名后的构建首页与工具页都不出现「画布」（conclude 判定用）；改名前的旧构建预期出现，只记录',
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

  // M6：各阶段结果带 run_label；两轮运行的证据混在一起时直接报错，不产结论。
  const stageLabels: Array<[string, string]> = []
  for (const [stage, obj] of [['converse', summary], ['evidence', evidenceResult], ['toggles', toggles], ['home-scan', homeScan]] as const) {
    const label = obj?.run_label
    if (typeof label === 'string' && label.trim().length > 0) stageLabels.push([stage, label])
  }
  const distinctLabels = new Set(stageLabels.map(([, label]) => label))
  if (distinctLabels.size > 1) {
    throw new LiveAdminError(
      'CONCLUDE_INPUTS_MISMATCH',
      `各阶段结果的 run_label 不一致（混了两轮运行）：${stageLabels.map(([stage, label]) => `${stage}=${label}`).join('、')}`,
      1,
      '全部阶段用同一个 --label 重跑，或把两轮证据放进不同目录。',
    )
  }

  const converseSteps = (summary?.steps ?? {}) as Record<string, Record<string, unknown>>
  const app1 = converseSteps.app1 ?? {}
  const app2 = converseSteps.app2 ?? {}
  const app1Labels = (app1.label_match ?? {}) as Record<string, string | null>
  // 各步结果的只读投影（结果文件是外部 JSON，形状在这里收口）。
  type ConverseCard = NonNullable<ConcludeInputs['converse']>['card']
  type ConverseBigTable = NonNullable<ConcludeInputs['converse']>['big_table']
  type ConverseCardClick = NonNullable<ConcludeInputs['converse']>['card_click']
  type ConverseShareQ = NonNullable<ConcludeInputs['converse']>['share_q']
  type ConverseNamedSkill = NonNullable<ConcludeInputs['converse']>['named_skill']
  const inputs: ConcludeInputs = {
    converse: {
      label_match: {
        app1: app1Labels,
        // H3：期望新文案 = 三个按钮都读到且都等于新文案（不是「有一个像就行」）。
        expected_new_ui: app1Labels.open === '在右侧打开' && app1Labels.saveDevice === '保存到本机' && app1Labels.saveSpace === '保存到空间',
      },
      app1_turn: { passed: Boolean(app1.passed), code: (app1.code as string | null | undefined) ?? null },
      card: converseSteps.card
        ? { ...(converseSteps.card as unknown as NonNullable<ConverseCard>), ran: true }
        : undefined,
      apps: {
        app1: {
          appId: (app1.app_id as string | null) ?? null,
          passed: Boolean(app1.passed),
          ran: Boolean(converseSteps.app1),
          code: (app1.code as string | null | undefined) ?? null,
        },
        app2: {
          appId: (app2.app_id as string | null) ?? null,
          passed: Boolean(app2.passed),
          distinct: Boolean(app2.distinct_from_app1),
          ran: Boolean(converseSteps.app2),
          code: (app2.code as string | null | undefined) ?? null,
        },
      },
      big_table: converseSteps['big-table']
        ? { ...(converseSteps['big-table'] as unknown as NonNullable<ConverseBigTable>), ran: true }
        : undefined,
      card_click: converseSteps['card-click']
        ? { ...(converseSteps['card-click'] as unknown as NonNullable<ConverseCardClick>), ran: true }
        : undefined,
      share_q: converseSteps['share-q']
        ? { ...(converseSteps['share-q'] as unknown as NonNullable<ConverseShareQ>), ran: true }
        : undefined,
      named_skill: converseSteps['named-skill']
        ? { ...(converseSteps['named-skill'] as unknown as NonNullable<ConverseNamedSkill>), ran: true }
        : undefined,
    },
    evidence: evidenceResult as ConcludeInputs['evidence'],
    toggles: toggles as ConcludeInputs['toggles'],
    home_scan: homeScan as ConcludeInputs['home_scan'],
  }

  const conclusions = mapConclusions(scenarioIds, inputs)
  const out = {
    schema_version: 1,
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
