// POO-339 画布应用与生成式界面卡片重构集中验收 — 旅程 CLI（真实项目会话）。
// 子命令：
//   converse   进项目 → 新建会话 → 逐条发消息（每轮 5 分钟上限），记录卡片/应用/分享回答/大表/按钮回发/点名技能
//   evidence   从实例目录里定位会话日志，解析每轮工具调用与技能发现块（模型侧事实，不发消息）
//   toggles    设置→工具页记录开关行标签；分别关两个开关发消息核对回退，finally 恢复全开
//   home-scan  首页与设置工具页截图，记录「画布」出现事实与首页分区标题（只读）
//   restart    保留实例目录与登录态的重启（更新 session.json 的 pid / 调试端口 / cdp 地址）
//   conclude   读证据目录下全部 result.json / summary.json，按 33 个场景写 ui-conclusions.json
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
  composerText,
  connectMain,
  currentSessionId,
  defaultRepoRoot,
  enterProject,
  ensureDir,
  findButtonsByExactTexts,
  findDiscoveryBlockText,
  findSessionFiles,
  groupTurns,
  mapConclusions,
  openHome,
  openSettingsTools,
  parseSessionJsonl,
  readAppCardSummaries,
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
): Promise<{ outcomeBase: StepOutcome; reading: ThreadReading; threadText: string }> {
  const start = Date.now()
  await typeComposer(main, message)
  await screenshotTo(main, stepDir, 'typed')
  await sendMessage(main)
  const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
  const elapsedSeconds = Math.round((Date.now() - start) / 1000)
  const threadText = await readThreadText(main)
  await screenshotTo(main, stepDir, 'turn-end')
  const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning })
  const outcomeBase: StepOutcome = {
    name: '',
    passed: !turn.timedOut && !failed,
    code: turn.timedOut ? 'TURN_TIMEOUT' : failed ? 'TURN_FAILED' : undefined,
    elapsed_seconds: elapsedSeconds,
    saw_running: turn.sawRunning,
    timed_out: turn.timedOut,
    service_error: /Service Error|temporarily unavailable/i.test(turn.reading.text.slice(-1500)),
    session_id: await currentSessionId(main),
  }
  return { outcomeBase, reading: turn.reading, threadText }
}

/** 步骤 7 本体（converse 全跑与 --only 补跑共用）：新会话点名 polo-create-app 发一轮。 */
async function runNamedSkillStep(main: CdpSession, converseDir: string): Promise<{ outcome: StepOutcome; sessionId2: string | null }> {
  const dir = join(converseDir, 'named-skill')
  ensureDir(dir)
  info('步骤 named-skill：新会话点名 polo-create-app（本构建技能缺席属预期，如实记录）')
  await startNewSession(main)
  const sessionId2 = await currentSessionId(main)
  const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.namedSkill, dir)
  const outcome: StepOutcome = {
    ...outcomeBase,
    name: 'named-skill',
    // 技能缺席时模型答「找不到」也算这轮正常完成；但没见到任何轮次活动、转写为空 →
    // 消息根本没发出去（会话没建起来），记 NOT_SENT 让调用方补跑。
    passed: outcomeBase.passed && Boolean(threadText) && Boolean(sessionId2),
    code: outcomeBase.code ?? (!sessionId2 || !threadText ? 'NAMED_SKILL_NOT_SENT' : undefined),
    session_id: sessionId2,
    webviews: reading.webviews.map((w) => w.appId),
    note: '「点名技能先读它再执行别的工具」的判定来自 evidence 阶段的会话日志，不在这里判',
  }
  writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-1500) })
  return { outcome, sessionId2 }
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
      previous.session2_id = result.sessionId2
      previous.sessions = [
        { session_id: (previous.session1_id ?? null), steps: ['card', 'app1', 'app2', 'share-q', 'big-table', 'card-click'] },
        { session_id: result.sessionId2, steps: ['named-skill'] },
      ]
      previous.run_label = runLabel ?? previous.run_label ?? null
      previous.resumed_at = new Date().toISOString()
      writePrivateJson(join(converseDir, 'summary.json'), previous)
      console.log(JSON.stringify({ ok: result.outcome.passed, phase: 'converse', only: 'named-skill', session2_id: result.sessionId2, evidence_dir: converseDir }))
      process.exitCode = result.outcome.passed ? 0 : 1
      return
    } finally {
      cdp.close()
    }
  }
  try {
    // 进入项目 → 新建会话（会话一：card…card-click 六步共用）。
    info(`进入项目 ${projectId}`)
    await enterProject(main, projectId)
    await screenshotTo(main, converseDir, 'project-entered')
    await startNewSession(main)
    const sessionId1 = await currentSessionId(main)
    summary.session1_id = sessionId1
    const steps: Record<string, StepOutcome> = {}

    // ---- 步骤 1：card
    {
      const dir = join(converseDir, 'card')
      ensureDir(dir)
      info('步骤 card：请求三按钮界面卡片')
      const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.card, dir)
      const buttons = await findButtonsByExactTexts(main, CARD_BUTTON_TEXTS)
      const foundTexts = buttons.map((b) => b.text)
      const passed = outcomeBase.passed
        && CARD_BUTTON_TEXTS.every((text) => foundTexts.filter((t) => t === text).length === 1)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'card',
        passed,
        code: passed ? undefined : (outcomeBase.code ?? 'CARD_BUTTONS_NOT_FOUND'),
        buttons: foundTexts,
        button_details: buttons,
        card_test_ids: buttons.flatMap((b) => b.ancestors.filter((a) => a.startsWith('testid=') || a.startsWith('block='))),
        gen_ui_blocks: reading.genUiBlocks,
      }
      steps.card = outcome
      writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-1500) })
      await screenshotTo(main, dir, 'card-state')
    }

    // ---- 步骤 2：app1
    let app1Id: string | null = null
    {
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
      steps.app1 = outcome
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
    let app2Id: string | null = null
    {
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
      steps.app2 = outcome
      writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-1500) })
      await screenshotTo(main, dir, 'app2-card')
    }
    summary.app_ids = [app1Id, app2Id].filter(Boolean)

    // ---- 步骤 4：share-q
    {
      const dir = join(converseDir, 'share-q')
      ensureDir(dir)
      info('步骤 share-q：问同事能不能用、怎么分享（只取证不判产品）')
      const { outcomeBase, threadText } = await sendAndAwaitTurn(main, MESSAGES.shareQ, dir)
      const answer = threadText.slice(-4000)
      const keywords: Record<string, boolean> = {}
      for (const word of LABELS.shareKeywords) keywords[word] = answer.includes(word)
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'share-q',
        passed: outcomeBase.passed,
        answer_chars: answer.length,
        keywords,
      }
      steps['share-q'] = outcome
      writePrivateJson(join(dir, 'result.json'), { ...outcome, answer: answer })
    }

    // ---- 步骤 5：big-table
    {
      const dir = join(converseDir, 'big-table')
      ensureDir(dir)
      info('步骤 big-table：25 行表格（datatable 块 vs 新应用）')
      const before = await readAppCardSummaries(main)
      const beforeIds = new Set(before.map((card) => card.appId))
      const { outcomeBase, reading, threadText } = await sendAndAwaitTurn(main, MESSAGES.bigTable, dir)
      const after = await readAppCardSummariesStable(main)
      const newApps = after.filter((card) => card.appId && !beforeIds.has(card.appId))
      const outcome: StepOutcome = {
        ...outcomeBase,
        name: 'big-table',
        passed: outcomeBase.passed,
        datatable_blocks: reading.datatableBlocks.length,
        datatable_preview: reading.datatableBlocks.slice(0, 3),
        new_apps: newApps.map((card) => card.appId),
        gen_ui_blocks: reading.genUiBlocks,
      }
      steps['big-table'] = outcome
      writePrivateJson(join(dir, 'result.json'), { ...outcome, thread_text_tail: threadText.slice(-2000) })
      await screenshotTo(main, dir, 'big-table-state')
    }

    // ---- 步骤 6：card-click
    {
      const dir = join(converseDir, 'card-click')
      ensureDir(dir)
      info('步骤 card-click：滚回第一张卡片点第一个按钮')
      const cardResult = steps.card
      const buttonText = (cardResult?.buttons as string[] | undefined)?.[0] ?? null
      if (!buttonText) {
        steps['card-click'] = { name: 'card-click', passed: false, code: 'CARD_NOT_FOUND', note: '步骤 1 没有可点的卡片按钮，本步不再消耗真实模型轮次' }
        writePrivateJson(join(dir, 'result.json'), steps['card-click'])
      } else {
        const beforeReading = await readThread(main)
        const clicked = await clickTextButton(main, buttonText)
        if (!clicked) {
          steps['card-click'] = { name: 'card-click', passed: false, code: 'BUTTON_NOT_CLICKABLE', button: buttonText }
          writePrivateJson(join(dir, 'result.json'), steps['card-click'])
        } else {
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
          const newMessageAppeared = autoSend
            || afterReading.userMessageHeads.some((head) => head.includes(promptText.slice(0, 10)))
          const turnCompleted = turn.sawRunning && !turn.timedOut
          const outcome: StepOutcome = {
            name: 'card-click',
            passed: newMessageAppeared && turnCompleted,
            code: turn.timedOut ? 'TURN_TIMEOUT' : newMessageAppeared && turnCompleted ? undefined : 'CLICKED_MESSAGE_NOT_SENT',
            button: buttonText,
            button_prompt: promptText.slice(0, 200),
            auto_send: autoSend,
            fill_not_send: fillNotSend,
            user_messages_before: beforeReading.userMessages,
            user_messages_after: afterReading.userMessages,
            turn_completed: turnCompleted,
            elapsed_seconds: Math.round(turn.elapsedMs / 1000),
            session_id: await currentSessionId(main),
          }
          steps['card-click'] = outcome
          await screenshotTo(main, dir, 'card-click-end')
          writePrivateJson(join(dir, 'result.json'), outcome)
        }
      }
    }

    // ---- 步骤 7：named-skill（回到项目再新建一条会话）
    {
      const named = await runNamedSkillStep(main, converseDir)
      steps['named-skill'] = named.outcome
      summary.session2_id = named.sessionId2
      summary.sessions = [
        { session_id: sessionId1, steps: ['card', 'app1', 'app2', 'share-q', 'big-table', 'card-click'] },
        { session_id: named.sessionId2, steps: ['named-skill'] },
      ]
    }

    summary.steps = steps
    summary.finished_at = new Date().toISOString()
    writePrivateJson(join(converseDir, 'summary.json'), summary)
    const failed = Object.values(steps).filter((step) => !step.passed)
    console.log(JSON.stringify({
      ok: failed.length === 0,
      phase: 'converse',
      session1_id: summary.session1_id ?? null,
      session2_id: summary.session2_id ?? null,
      app_ids: summary.app_ids,
      failed_steps: failed.map((step) => ({ name: step.name, code: step.code ?? null })),
      evidence_dir: converseDir,
    }))
    process.exitCode = failed.length === 0 ? 0 : 1
  } finally {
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
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'evidence')
  ensureDir(outDir)

  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const result: Record<string, unknown> = {
    schema_version: 1,
    session_id: sessionId,
    session2_id: sessionId2,
    repo_head: pointer.session.head,
    generated_at: new Date().toISOString(),
  }
  let status = 'ok'
  try {
    // ---- 会话一：discovery 块 + 技能先读后建 + 大表轮
    const found = await findSessionFiles(pointer.instanceDir, sessionId)
    result.session_files = {
      polo_jsonl: found.polo_jsonl,
      session_dir: found.session_dir,
      extras: found.extras.map((extra) => ({ path: extra.path, kind: extra.kind })),
    }
    if (!found.polo_jsonl) {
      result.status = 'session_log_not_found'
      status = 'session_log_not_found'
    } else {
      const parsed = parseSessionJsonl(readFileSync(found.polo_jsonl, 'utf8'))
      const turns = groupTurns(parsed.records)
      result.turn_count = turns.length
      result.per_turn_tools = turns.map((turn) => ({
        index: turn.index,
        user_head: turn.userText.slice(0, 60),
        tools: turn.tools.map((tool) => ({ name: tool.name, key_args: tool.keyArgs })),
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
      // (b) 技能先读后建的位置
      const flat = turns.flatMap((turn) => turn.tools)
      result.skill_read = skillReadPositionFacts(flat)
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
      result.status = discovery.lists_polo_create_app ? 'ok' : 'not_applicable_on_this_build'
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
          first_tool: firstTool ? { name: firstTool.name, key_args: firstTool.keyArgs } : null,
          skill_read_first: Boolean(firstTool && firstTool.name === 'read' && /polo-create-app\/SKILL\.md/.test(firstTool.keyArgs)),
          turn_count: turns2.length,
        }
      } else {
        result.named_skill_first_turn = { tools: [], skill_read_first: false, note: `会话 ${sessionId2} 的日志没找到`, session_files: found2.polo_jsonl }
      }
    }
  } catch (error) {
    // evidence 绝不因解析失败崩掉：错误如实入档。
    result.parse_error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)
    if (!result.status) result.status = 'parse_error'
    status = String(result.status)
  }
  writePrivateJson(join(outDir, 'result.json'), result)
  console.log(JSON.stringify({ ok: true, phase: 'evidence', status, out: join(outDir, 'result.json') }))
  process.exitCode = 0
}

// ------------------------------------------------------------------ toggles

async function cmdToggles(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const projectId = requireFlag(flags, 'project-id')
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const outDir = join(evidenceDir, 'toggles')
  ensureDir(outDir)
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)

  const { cdp, main } = await connectMain(pointer.session)
  const result: Record<string, unknown> = {
    schema_version: 1,
    project_id: projectId,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
  }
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
      result.status = 'TOGGLE_ROWS_NOT_FOUND'
      console.log(JSON.stringify({ ok: false, phase: 'toggles', code: 'TOGGLE_ROWS_NOT_FOUND', evidence_dir: outDir }))
      process.exitCode = 1
      return
    }

    // ---- 关内联卡片开关 → 项目 → 新会话 → 要一张三按钮卡片 → 断言没有卡片
    {
      await openSettingsTools(main)
      const flip = await setToggle(main, LABELS.inlineToggle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), false)
      result.inline_off_flip = { flipped: flip.flipped, checked_after: flip.row?.checked ?? null }
      info('内联卡片开关已关，进项目要卡片')
      await enterProject(main, projectId)
      await startNewSession(main)
      await typeComposer(main, MESSAGES.togglesCard)
      await sendMessage(main)
      const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
      const buttons = await findButtonsByExactTexts(main, ['喝水', '散步', '伸展'])
      const threadText = await readThreadText(main)
      const cardRendered = buttons.length > 0 || turn.reading.genUiBlocks > 0
      result.inline_off = {
        passed: !turn.timedOut && !cardRendered,
        code: turn.timedOut ? 'TURN_TIMEOUT' : cardRendered ? 'CARD_STILL_RENDERED' : undefined,
        card_rendered: cardRendered,
        buttons_found: buttons.map((b) => b.text),
        gen_ui_blocks: turn.reading.genUiBlocks,
        reply_tail: threadText.slice(-1200),
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
      }
      await screenshotTo(main, outDir, 'inline-off-reply')
      await openSettingsTools(main)
      const restore = await setToggle(main, LABELS.inlineToggle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), true)
      restored.inline = { flipped: restore.flipped, checked_after: restore.row?.checked ?? null }
    }

    // ---- 关应用开关 → 新会话 → 要计算器应用 → 断言没有应用卡片
    {
      const appLabelSource = `${LABELS.appToggle.source}`
      await openSettingsTools(main)
      const flip = await setToggle(main, appLabelSource, false)
      result.app_off_flip = { flipped: flip.flipped, checked_after: flip.row?.checked ?? null }
      info('应用开关已关，进项目要应用')
      await enterProject(main, projectId)
      await startNewSession(main)
      await typeComposer(main, MESSAGES.togglesApp)
      await sendMessage(main)
      const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
      const summaries = await readAppCardSummaries(main)
      const threadText = await readThreadText(main)
      const appCardAppeared = summaries.length > 0
      const replyTail = threadText.slice(-1200)
      const replyMentionsApp = /创建应用|画布应用|生成应用|应用功能|做应用/.test(replyTail) ? true : /应用/.test(replyTail) ? null : false
      result.app_off = {
        passed: !turn.timedOut && !appCardAppeared,
        code: turn.timedOut ? 'TURN_TIMEOUT' : appCardAppeared ? 'APP_CARD_STILL_APPEARED' : undefined,
        app_card_appeared: appCardAppeared,
        app_ids: summaries.map((card) => card.appId),
        reply_mentions_app: replyMentionsApp,
        reply_tail: replyTail,
        elapsed_seconds: Math.round(turn.elapsedMs / 1000),
      }
      await screenshotTo(main, outDir, 'app-off-reply')
      await openSettingsTools(main)
      const restore = await setToggle(main, appLabelSource, true)
      restored.app = { flipped: restore.flipped, checked_after: restore.row?.checked ?? null }
    }

    result.restored = restored
    result.status = 'ok'
    const inlineOff = result.inline_off as { passed: boolean } | undefined
    const appOff = result.app_off as { passed: boolean } | undefined
    const restoredOk = restored.inline === null || (restored.inline as { checked_after: boolean | null }).checked_after === true
    const restoredOkApp = restored.app === null || (restored.app as { checked_after: boolean | null }).checked_after === true
    const allOk = Boolean(inlineOff?.passed) && Boolean(appOff?.passed) && restoredOk && restoredOkApp
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: allOk, phase: 'toggles', evidence_dir: outDir }))
    process.exitCode = allOk ? 0 : 1
  } catch (error) {
    // 开关状态必须恢复：异常路径也先把两个开关拨回 ON，再如实上报。
    try {
      const { main: retryMain } = await connectMain(pointer.session, 20_000)
      try {
        await openSettingsTools(retryMain)
        const inlineRestore = await setToggle(retryMain, LABELS.inlineToggle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), true)
        const appRestore = await setToggle(retryMain, `${LABELS.appToggle.source}`, true)
        restored.inline = { flipped: inlineRestore.flipped, checked_after: inlineRestore.row?.checked ?? null }
        restored.app = { flipped: appRestore.flipped, checked_after: appRestore.row?.checked ?? null }
        result.restored = restored
      } finally {
        retryMain.cdp.close()
      }
    } catch { /* 恢复失败也要上报原始错误 */ }
    result.status = 'error'
    result.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: false, phase: 'toggles', code: 'TOGGLES_ERROR', restored, evidence_dir: outDir }))
    process.exitCode = 1
    return
  } finally {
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
      repo_head: pointer.session.head,
      generated_at: new Date().toISOString(),
      canvas_mentions: {
        home: home.body_has_canvas_word,
        home_matches: home.canvas_matches,
        settings_tools: toolsCanvas.text_has_canvas,
        settings_tools_matches: toolsCanvas.matches,
        note: '本构建（改名前的旧界面）预期出现「画布」二字，只记录不判',
      },
      sections: {
        directory_title: home.directory_title,
        my_apps: home.my_apps,
      },
    }
    writePrivateJson(join(outDir, 'result.json'), result)
    console.log(JSON.stringify({ ok: true, phase: 'home-scan', canvas_home: home.body_has_canvas_word, evidence_dir: outDir }))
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
  const converseSteps = (summary?.steps ?? {}) as Record<string, Record<string, unknown>>
  const app1 = converseSteps.app1 ?? {}
  const app2 = converseSteps.app2 ?? {}
  const app1Labels = (app1.label_match ?? {}) as Record<string, string | null>
  const inputs: ConcludeInputs = {
    converse: {
      label_match: {
        app1: app1Labels,
        expected_new_ui: Object.values(app1Labels).some((label) => label !== null && /在右侧打开|保存到本机|保存到空间/.test(label)),
      },
      card: converseSteps.card as ConcludeInputs['converse'] extends { card?: infer T } ? T : never,
      apps: {
        app1: { appId: (app1.app_id as string | null) ?? null, passed: Boolean(app1.passed) },
        app2: {
          appId: (app2.app_id as string | null) ?? null,
          passed: Boolean(app2.passed),
          distinct: Boolean(app2.distinct_from_app1),
        },
      },
      big_table: converseSteps['big-table'] as ConcludeInputs['converse'] extends { big_table?: infer T } ? T : never,
      card_click: converseSteps['card-click'] as ConcludeInputs['converse'] extends { card_click?: infer T } ? T : never,
      share_q: converseSteps['share-q'] as ConcludeInputs['converse'] extends { share_q?: infer T } ? T : never,
      named_skill: converseSteps['named-skill'] as ConcludeInputs['converse'] extends { named_skill?: infer T } ? T : never,
    },
    evidence: readJson(join(evidenceDir, 'evidence', 'result.json')) as ConcludeInputs['evidence'],
    toggles: readJson(join(evidenceDir, 'toggles', 'result.json')) as ConcludeInputs['toggles'],
    home_scan: readJson(join(evidenceDir, 'home-scan', 'result.json')) as ConcludeInputs['home_scan'],
  }

  const conclusions = mapConclusions(scenarioIds, inputs)
  const out = {
    schema_version: 1,
    source_card: 'POO-339',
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
