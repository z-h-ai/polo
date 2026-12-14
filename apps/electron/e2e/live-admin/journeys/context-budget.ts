#!/usr/bin/env bun
/**
 * POO-345 上下文瘦身集中验收 — 真实 Electron 预发项目会话旅程 CLI。
 *
 * 子命令：
 *   set-flags   向隔离实例的 `<instanceDir>/config/config.json` 写入 `contextStablePrefix`
 *               与 `contextOnDemand`（必须在 launch + login 之后执行，绝不触碰日常 `~/.polo-ai`）。
 *   converse    连接已登录的隔离预发客户端，进入企业验收项目，跑 4 个真实项目会话场景：
 *               - A：3 轮项目对话（第 1→2 轮跨自然分钟边界触发关闭态分钟级时间戳失效）+ 第 3 轮 render_ui 卡片；
 *               - B：新会话首轮明确点名 render_ui（验证点名预加载免额外 load_tools 往返）；
 *               - C：新会话首轮未点名但需要检索项目资料（验证 project_context_search 按需加载与执行）；
 *               - E：新会话 [skill:polo-create-app] 点名技能（验证技能目录与读前授权路径不变）。
 *               逐轮落盘脱敏证据（0600，在仓库工作树外），并汇总本实例所有会话的 `.pi-sessions/*.jsonl`
 *               token 用量与缓存命中率（复用 scripts/context-budget/report.ts）。
 *
 * 红线：不改产品代码、不改 cdp.ts / launch.ts、绝不连生产管理台、绝不打印账号/密码、每轮只发一次不重试。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { evaluate, redactSecrets, sleep, type CdpSession } from '../cdp.ts'
import { assertOutsideRepo, resolveInstanceDir } from '../launch.ts'
import {
  TURN_TIMEOUT_MS,
  chatTextEnvSignals,
  chatTextLooksLikeError,
  connectMain,
  currentSessionId,
  defaultRepoRoot,
  enterProject,
  ensureDir,
  envBlockedDecision,
  envSignalsFromDiagLog,
  envSignalsFromSessionRecords,
  findSessionFiles,
  groupTurns,
  parseSessionJsonl,
  readSessionPointer,
  readThread,
  screenshotTo,
  sendMessage,
  startNewSession,
  turnFailed,
  turnHasRealAssistantReply,
  typeComposer,
  waitTurnEnd,
  writePrivateJson,
  type EnvSignalFinding,
} from './apps-refactor-lib.ts'
import { analyzeSessionFile, groupTotals, type SessionAnalysis } from '../../../../../scripts/context-budget/report.ts'

const LOG_PREFIX = '[context-budget-journey]'
const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'
const DEFAULT_PROJECT_ID = 'prj_8004c9d9-bcf4-4c01-ba19-dfa85a7116ee'

function argValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined
}

function parseBool(v: string | undefined, name: string): boolean {
  if (v === 'true') return true
  if (v === 'false') return false
  throw new Error(`${name} must be true or false (got ${String(v)})`)
}

/** POO-354: `--on-demand` carries the app's tri-state (`true | false | 'auto'`). */
type OnDemandSetting = boolean | 'auto'

function isOnDemandSetting(v: unknown): v is OnDemandSetting {
  return v === true || v === false || v === 'auto'
}

function parseOnDemandFlag(v: string | undefined, name: string): OnDemandSetting {
  if (v === 'true') return true
  if (v === 'false') return false
  if (v === 'auto') return 'auto'
  throw new Error(`${name} must be true, false or auto (got ${String(v)})`)
}

/**
 * POO-354: read the tri-state contextOnDemand actually in effect for the
 * instance (same resolution as getContextOnDemandSetting):
 * 1. a user-written value that is present wins outright — a valid tri-state
 *    passes through, a CORRUPT one fails CLOSED to false (never falls through
 *    to the bundled default, so a typo cannot silently enable 'auto');
 * 2. otherwise the bundled config-defaults.json value, else undefined.
 * NEVER Boolean() coercion: `Boolean('auto')` would report the provider-aware
 * 'auto' mode as plain on.
 */
function readOnDemandSetting(
  userConfig: Record<string, unknown>,
  bundledDefaults: Record<string, unknown>,
): OnDemandSetting | undefined {
  if (Object.hasOwn(userConfig, 'contextOnDemand') && userConfig.contextOnDemand !== undefined) {
    return isOnDemandSetting(userConfig.contextOnDemand) ? userConfig.contextOnDemand : false
  }
  const bundled = bundledDefaults.defaults as Record<string, unknown> | undefined
  if (bundled && isOnDemandSetting(bundled.contextOnDemand)) return bundled.contextOnDemand as OnDemandSetting
  return undefined
}

async function cmdSetFlags(argv: string[]): Promise<void> {
  const repoRoot = resolve(argValue(argv, '--repo-root') ?? defaultRepoRoot())
  const instance = Number(argValue(argv, '--instance') ?? '1')
  const instanceRoot = argValue(argv, '--instance-root')
  const stablePrefix = parseBool(argValue(argv, '--stable-prefix'), '--stable-prefix')
  const onDemand = parseOnDemandFlag(argValue(argv, '--on-demand'), '--on-demand')

  const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
  assertOutsideRepo(instanceDir, repoRoot, '实例目录')
  const cfgDir = join(instanceDir, 'config')
  const cfgPath = join(cfgDir, 'config.json')
  mkdirSync(cfgDir, { recursive: true })
  const current = existsSync(cfgPath)
    ? (JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>)
    : {}
  current.contextStablePrefix = stablePrefix
  current.contextOnDemand = onDemand
  writeFileSync(cfgPath, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify({
    ok: true,
    instance,
    configPath: cfgPath,
    contextStablePrefix: current.contextStablePrefix,
    contextOnDemand: current.contextOnDemand,
  }, null, 2))
}

interface TurnResult {
  turnLabel: string
  passed: boolean
  envBlocked: boolean
  code?: string
  elapsedSeconds: number
  sessionId: string | null
  inlineCardCount?: number
  replyChars: number
  toolsUsed: string[]
  screenshot?: string | null
  envSignals: EnvSignalFinding[]
}

interface ScenarioResult {
  scenarioId: string
  sessionId: string | null
  piSessionFiles: string[]
  turns: TurnResult[]
  usage: SessionAnalysis | null
  passed: boolean
}

async function waitNextCalendarMinute(): Promise<number> {
  const startMin = new Date().getMinutes()
  const startMs = Date.now()
  while (new Date().getMinutes() === startMin && Date.now() - startMs < 70_000) {
    await sleep(1000)
  }
  return Math.round((Date.now() - startMs) / 1000)
}

async function collectTurnEnvSignals(
  instanceDir: string,
  sessionId: string | null,
  userNeedle: string,
  startedAtMs: number,
  chatText: string,
): Promise<{ signals: EnvSignalFinding[]; realReply: boolean | null; toolsUsed: string[]; piFiles: string[] }> {
  const signals: EnvSignalFinding[] = [...chatTextEnvSignals(chatText)]
  let realReply: boolean | null = null
  let toolsUsed: string[] = []
  const piFiles: string[] = []
  try {
    if (sessionId) {
      const found = await findSessionFiles(instanceDir, sessionId)
      const texts: string[] = []
      if (found.polo_jsonl) texts.push(readFileSync(found.polo_jsonl, 'utf8'))
      for (const extra of found.extras) {
        if (extra.path.includes('.pi-sessions') && extra.path.endsWith('.jsonl')) {
          piFiles.push(extra.path)
        }
        try { texts.push(readFileSync(extra.path, 'utf8')) } catch { /* ignore */ }
      }
      const records = texts.flatMap(t => parseSessionJsonl(t).records)
      signals.push(...envSignalsFromSessionRecords(records, { userNeedle }))
      realReply = turnHasRealAssistantReply(records, userNeedle)
      const turns = groupTurns(records)
      const matched = [...turns].reverse().find(t => t.userText.includes(userNeedle))
      if (matched) {
        toolsUsed = matched.tools.map(t => t.name)
      }
    }
  } catch { /* best-effort */ }
  try {
    const diagLog = join(instanceDir, 'config', 'logs', 'diag.log')
    if (existsSync(diagLog)) {
      signals.push(...envSignalsFromDiagLog(readFileSync(diagLog, 'utf8'), { afterMs: startedAtMs }))
    }
  } catch { /* ignore */ }
  return { signals: signals.slice(0, 6), realReply, toolsUsed, piFiles }
}

async function runSingleTurn(
  main: CdpSession,
  instanceDir: string,
  stepDir: string,
  turnLabel: string,
  message: string,
): Promise<{ result: TurnResult; piFiles: string[] }> {
  ensureDir(stepDir)
  const start = Date.now()
  const before = await readThread(main)
  await typeComposer(main, message)
  await sendMessage(main)
  const turn = await waitTurnEnd(main, { timeoutMs: TURN_TIMEOUT_MS })
  const elapsedSeconds = Math.round((Date.now() - start) / 1000)
  const shot = await screenshotTo(main, stepDir, `${turnLabel}-end`)
  const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
  const sessionId = await currentSessionId(main)
  const { signals, realReply, toolsUsed, piFiles } = await collectTurnEnvSignals(
    instanceDir,
    sessionId ?? null,
    message.slice(0, 18),
    start,
    turn.reading.lastTurnText || turn.reading.text.slice(-1500),
  )
  const envBlocked = envBlockedDecision({
    signals,
    realReply,
    chatReplyChars: turn.reading.lastTurnText.trim().length,
    chatTextHasErrorSignal: chatTextLooksLikeError(turn.reading.lastTurnText),
  })
  const chatPaneOk = turn.reading.chat_pane_ok !== false
  const cardCount = Number((turn.reading as unknown as { genuiCount?: number }).genuiCount ?? 0)
  const passed = !turn.timedOut && !failed && !envBlocked && chatPaneOk

  console.error(
    `${LOG_PREFIX} ${turnLabel}: passed=${passed} envBlocked=${envBlocked} elapsed=${elapsedSeconds}s `
    + `tools=[${toolsUsed.join(',')}] cards=${cardCount} replyChars=${turn.reading.lastTurnText.trim().length}`,
  )
  return {
    result: {
      turnLabel,
      passed,
      envBlocked,
      ...(turn.timedOut ? { code: 'TURN_TIMEOUT' } : envBlocked ? { code: 'ENV_BLOCKED' } : failed ? { code: 'TURN_FAILED' } : !chatPaneOk ? { code: 'CHAT_PANE_READ_FAILED' } : {}),
      elapsedSeconds,
      sessionId: sessionId ?? null,
      inlineCardCount: cardCount,
      replyChars: turn.reading.lastTurnText.trim().length,
      toolsUsed,
      screenshot: shot,
      envSignals: signals,
    },
    piFiles,
  }
}

async function cmdConverse(argv: string[]): Promise<void> {
  const repoRoot = resolve(argValue(argv, '--repo-root') ?? defaultRepoRoot())
  const instance = Number(argValue(argv, '--instance') ?? '1')
  const instanceRoot = argValue(argv, '--instance-root')
  const evidenceDir = resolve(argValue(argv, '--evidence-dir') ?? '')
  const projectId = argValue(argv, '--project') ?? DEFAULT_PROJECT_ID
  const label = argValue(argv, '--label') ?? `instance-${instance}`
  if (!evidenceDir) throw new Error('--evidence-dir is required')
  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')

  const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
  assertOutsideRepo(instanceDir, repoRoot, '实例目录')
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const sessionInfo = pointer.session
  if (!sessionInfo.admin_url.includes(STAGING_HOSTNAME)) {
    throw new Error(`Refusing non-staging admin_url: ${sessionInfo.admin_url}`)
  }

  const runDir = join(evidenceDir, `electron-${label}`)
  ensureDir(runDir)

  // Read flags actually present in instance config (POO-354: preserve the
  // contextOnDemand tri-state instead of Boolean() coercion, falling back to
  // the synced config-defaults.json when the user config omits the key).
  const cfgPath = join(instanceDir, 'config', 'config.json')
  const cfg = existsSync(cfgPath) ? (JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>) : {}
  const defaultsPath = join(instanceDir, 'config', 'config-defaults.json')
  const bundledDefaults = existsSync(defaultsPath)
    ? (JSON.parse(readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>)
    : {}
  const flags = {
    contextStablePrefix: Boolean(cfg.contextStablePrefix),
    contextOnDemand: readOnDemandSetting(cfg, bundledDefaults),
  }

  const { cdp, main } = await connectMain(sessionInfo)
  const scenarios: ScenarioResult[] = []
  const allAnalyses: SessionAnalysis[] = []

  try {
    await enterProject(main, projectId)
    await screenshotTo(main, runDir, 'project-entered')

    // ── Scenario A: 3-turn project conversation crossing a calendar minute + Turn 3 render_ui ──
    {
      await startNewSession(main)
      const dir = join(runDir, 'scenario-A')
      const turns: TurnResult[] = []
      const piFilesSet = new Set<string>()

      const t1 = await runSingleTurn(
        main, instanceDir, dir, 'A-turn1',
        '你好，我们现在进入这个项目会话。请只用一句话确认你已就绪，这一轮不要调用任何工具。',
      )
      turns.push(t1.result)
      for (const f of t1.piFiles) piFilesSet.add(f)

      if (t1.result.passed) {
        console.error(`${LOG_PREFIX} Scenario A: waiting for next calendar minute boundary before turn 2...`)
        const waitedSec = await waitNextCalendarMinute()
        console.error(`${LOG_PREFIX} Scenario A: crossed minute boundary after ${waitedSec}s`)

        const t2 = await runSingleTurn(
          main, instanceDir, dir, 'A-turn2',
          '好的，请再用一句话说明你支持哪些常见文档类型（如 PDF、Word、Excel），这一轮也不要调用任何工具。',
        )
        turns.push(t2.result)
        for (const f of t2.piFiles) piFilesSet.add(f)

        if (t2.result.passed) {
          const t3 = await runSingleTurn(
            main, instanceDir, dir, 'A-turn3-card',
            '现在请帮我在对话里渲染一张简短的交互式选择卡片，标题写「项目下一步」，包含三个选项按钮：整理需求、核对数据、生成周报。',
          )
          turns.push(t3.result)
          for (const f of t3.piFiles) piFilesSet.add(f)
        }
      }

      const sid = turns[turns.length - 1]?.sessionId ?? null
      const piFiles = [...piFilesSet]
      const usage = piFiles[0] ? analyzeSessionFile(piFiles[0]) : null
      if (usage) allAnalyses.push(usage)
      scenarios.push({
        scenarioId: 'A',
        sessionId: sid,
        piSessionFiles: piFiles,
        turns,
        usage,
        passed: turns.length === 3 && turns.every(t => t.passed),
      })
    }

    // ── Scenario B: New session Turn 1 explicit mention render_ui (preload, no load_tools round-trip) ──
    {
      await startNewSession(main)
      const dir = join(runDir, 'scenario-B')
      const t1 = await runSingleTurn(
        main, instanceDir, dir, 'B-turn1-preload',
        '请直接调用 render_ui 渲染一张状态确认卡片，标题写「预加载验收」，列出两条状态：环境就绪、工具可用。',
      )
      const usage = t1.piFiles[0] ? analyzeSessionFile(t1.piFiles[0]) : null
      if (usage) allAnalyses.push(usage)
      scenarios.push({
        scenarioId: 'B',
        sessionId: t1.result.sessionId,
        piSessionFiles: t1.piFiles,
        turns: [t1.result],
        usage,
        passed: t1.result.passed && t1.result.toolsUsed.some(t => t.includes('render_ui')),
      })
    }

    // ── Scenario C: New session Turn 1 needing project_context_search without naming it ──
    {
      await startNewSession(main)
      const dir = join(runDir, 'scenario-C')
      const t1 = await runSingleTurn(
        main, instanceDir, dir, 'C-turn1-project-search',
        '请检索一下当前项目里已有的资料或文件清单，用两句话总结检索结果。',
      )
      const usage = t1.piFiles[0] ? analyzeSessionFile(t1.piFiles[0]) : null
      if (usage) allAnalyses.push(usage)
      scenarios.push({
        scenarioId: 'C',
        sessionId: t1.result.sessionId,
        piSessionFiles: t1.piFiles,
        turns: [t1.result],
        usage,
        passed: t1.result.passed && t1.result.toolsUsed.some(t => t.includes('project_context')),
      })
    }

    // ── Scenario E: New session [skill:polo-create-app] explicit mention ──
    {
      await startNewSession(main)
      const dir = join(runDir, 'scenario-E')
      const t1 = await runSingleTurn(
        main, instanceDir, dir, 'E-turn1-skill',
        '[skill:polo-create-app] 请先阅读该技能说明，然后用两句话总结什么时候适合渲染卡片、什么时候适合创建小应用（本次不要实际生成应用）。',
      )
      const usage = t1.piFiles[0] ? analyzeSessionFile(t1.piFiles[0]) : null
      if (usage) allAnalyses.push(usage)
      scenarios.push({
        scenarioId: 'E',
        sessionId: t1.result.sessionId,
        piSessionFiles: t1.piFiles,
        turns: [t1.result],
        usage,
        passed: t1.result.passed && t1.result.toolsUsed.some(t => t.toLowerCase() === 'read'),
      })
    }
  } finally {
    cdp.close()
  }

  const summary = {
    label,
    instance,
    projectId,
    repoHead: sessionInfo.head,
    flags,
    scenarios: scenarios.map(s => ({
      scenarioId: s.scenarioId,
      sessionId: s.sessionId,
      piSessionFiles: s.piSessionFiles,
      passed: s.passed,
      turns: s.turns,
      usageSummary: s.usage
        ? {
            requestCount: s.usage.requestCount,
            totals: s.usage.totals,
            aggregateHitRate: s.usage.aggregateHitRate,
            cacheReported: s.usage.cacheReported,
            turnStart: s.usage.turnStart,
            firstRequest: s.usage.firstRequest,
          }
        : null,
    })),
    groupTotals: groupTotals(allAnalyses),
  }

  const outFile = join(runDir, 'summary.json')
  writePrivateJson(outFile, JSON.parse(redactSecrets(JSON.stringify(summary))))
  console.log(JSON.stringify({ ok: true, outFile, flags, groupTotals: summary.groupTotals, scenarioPassed: scenarios.map(s => ({ id: s.scenarioId, passed: s.passed, tools: s.turns.map(t => t.toolsUsed) })) }, null, 2))
}

async function cmdPrepareLogin(argv: string[]): Promise<void> {
  const repoRoot = resolve(argValue(argv, '--repo-root') ?? defaultRepoRoot())
  const instance = Number(argValue(argv, '--instance') ?? '1')
  const instanceRoot = argValue(argv, '--instance-root')
  const instanceDir = resolveInstanceDir(repoRoot, instance, instanceRoot)
  assertOutsideRepo(instanceDir, repoRoot, '实例目录')
  const pointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const { cdp, main } = await connectMain(pointer.session)
  try {
    const clicked = await evaluate<string | null>(main, `(() => {
      const btn = [...document.querySelectorAll('button')].find(b => /密码登录|Password/i.test((b.textContent || '').trim()));
      if (!btn) return null;
      btn.click();
      return (btn.textContent || '').trim();
    })()`)
    await sleep(500)
    console.log(JSON.stringify({ ok: true, clicked }))
  } finally {
    cdp.close()
  }
}

const subcmd = process.argv[2]
const rest = process.argv.slice(3)

if (subcmd === 'set-flags') {
  await cmdSetFlags(rest)
} else if (subcmd === 'prepare-login') {
  await cmdPrepareLogin(rest)
} else if (subcmd === 'converse') {
  await cmdConverse(rest)
} else {
  console.error('Usage: bun context-budget.ts <set-flags|prepare-login|converse> [options]')
  process.exitCode = 1
}
