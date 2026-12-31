/**
 * POO-666 — state.json 状态机：游标、handoff 写出、结果文件校验、断点续跑、退出码。
 *
 * `next` 的语义（Plan）：从 state.json 游标起执行脚本能做的全部工作，直到写出一个
 * handoff（退 4）或旅程结束。Agent 循环＝`next` →（4）→ 做浏览器步、写结果文件 →
 * `next` → …。退出码（所有子命令一致）：0 全绿；1 有检查未过；2 前置不满足且未起
 * 任何东西；3 红单需人（NEED_USER:*）；4 已写出 handoff 等 Agent；5 仍有带标记的
 * 测试应用残留。
 *
 * 判红纪律（假绿洞）：handoff 结果文件缺失或 schema 不合法 → 对应检查记 false，
 * 绝不当通过；checks 追加进 E/checks-log.jsonl（崩溃续跑时重读，state.json 只存游标
 * 与判定向的元数据）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// 证据目录布局
// ---------------------------------------------------------------------------

export interface EvidencePaths {
  root: string
  stateFile: string
  handoffDir: string
  agentDir: string
  createdAppFile: string
  preflightFile: string
  resultsFile: string
  reportFile: string
  checksLogFile: string
  poloDir: string
  feishuDir: string
  adminDir: string
  fixtureBackupDir: string
}

export function evidencePaths(evidenceDir: string): EvidencePaths {
  const root = evidenceDir
  return {
    root,
    stateFile: join(root, 'state.json'),
    handoffDir: join(root, 'handoff'),
    agentDir: join(root, 'agent'),
    createdAppFile: join(root, 'created-app.json'),
    preflightFile: join(root, 'preflight.json'),
    resultsFile: join(root, 'results.json'),
    reportFile: join(root, 'REPORT.md'),
    checksLogFile: join(root, 'checks-log.jsonl'),
    poloDir: join(root, 'polo'),
    feishuDir: join(root, 'feishu'),
    adminDir: join(root, 'admin'),
    fixtureBackupDir: join(root, 'fixture-backup'),
  }
}

/** 建证据目录骨架（幂等；0700）。 */
export function ensureEvidenceDirs(paths: EvidencePaths): void {
  for (const dir of [paths.root, paths.handoffDir, paths.agentDir, paths.poloDir, paths.feishuDir, paths.adminDir, paths.fixtureBackupDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
}

// ---------------------------------------------------------------------------
// 步骤序列（编号即 handoff/证据前缀；kind=agent 的步骤写 handoff 等结果文件）
// ---------------------------------------------------------------------------

export interface StepDef {
  num: string
  name: string
  kind: 'script' | 'agent'
  /** handoff 文件主名（agent 步专用）。 */
  handoff?: string
}

export const STEP_SEQUENCE: readonly StepDef[] = [
  { num: '01', name: 'preflight', kind: 'script' },
  { num: '02', name: 'instance-up', kind: 'script' },
  { num: '03', name: 'H01', kind: 'agent', handoff: 'H01-iab-precheck-and-admin-list' },
  { num: '04', name: 'connect-new-start', kind: 'script' },
  { num: '05', name: 'create-rename', kind: 'script' },
  { num: '06', name: 'authorize', kind: 'script' },
  { num: '07', name: 'settle-check', kind: 'script' },
  { num: '08', name: 'identity-verify', kind: 'script' },
  { num: '09', name: 'H02', kind: 'agent', handoff: 'H02-chat-text' },
  { num: '10', name: 'H03', kind: 'agent', handoff: 'H03-chat-image-text' },
  { num: '11', name: 'H04', kind: 'agent', handoff: 'H04-chat-quote' },
  { num: '12', name: 'chat-verify', kind: 'script' },
  { num: '13', name: 'disconnect-bot', kind: 'script' },
  { num: '14', name: 'H05-resolve', kind: 'agent', handoff: 'H05-admin-cleanup-resolve' },
  { num: '15', name: 'cleanup-resolve-verify', kind: 'script' },
  { num: '16', name: 'H05-destroy', kind: 'agent', handoff: 'H05-admin-cleanup-destroy' },
  { num: '17', name: 'cleanup-destroy-verify', kind: 'script' },
  { num: '18', name: 'select-existing', kind: 'script' },
  { num: '19', name: 'H06', kind: 'agent', handoff: 'H06-chat-fixed-roundtrip' },
  { num: '20', name: 'chat-fixed-verify', kind: 'script' },
  { num: '21', name: 'finalize', kind: 'script' },
] as const

// ---------------------------------------------------------------------------
// state.json
// ---------------------------------------------------------------------------

export interface CreatedAppRecord {
  runId: string
  marker: string
  name: string
  appId: string
  createdAt: string
}

export interface JourneyState {
  schema_version: 1
  runId: string
  marker: string
  botName: string
  /** 当前游标＝下一个要执行的步骤在 STEP_SEQUENCE 里的下标。 */
  stepIndex: number
  phase: 'running' | 'cleanup-standalone'
  createdApp: CreatedAppRecord | null
  fixedBot: string | null
  preListApps: Array<{ id: string; name: string }>
  instance: { instance: number; instanceRoot: string; adminUrl: string; accountProfile: string; started: boolean }
  turnsUsed: number
  startedAt: string
  /** 走过的 agent 步记录（num → status），续跑时校验用。 */
  agentSteps: Record<string, 'ok' | 'selector_failed' | 'login_required' | 'failed'>
}

export function initialState(input: Pick<JourneyState, 'runId' | 'marker' | 'botName'> & Partial<JourneyState>): JourneyState {
  return {
    schema_version: 1,
    runId: input.runId,
    marker: input.marker,
    botName: input.botName,
    stepIndex: input.stepIndex ?? 0,
    phase: input.phase ?? 'running',
    createdApp: input.createdApp ?? null,
    fixedBot: input.fixedBot ?? null,
    preListApps: input.preListApps ?? [],
    instance: input.instance ?? { instance: 66, instanceRoot: '', adminUrl: '', accountProfile: 'enterprise', started: false },
    turnsUsed: input.turnsUsed ?? 0,
    startedAt: input.startedAt ?? new Date().toISOString(),
    agentSteps: input.agentSteps ?? {},
  }
}

export function loadState(paths: EvidencePaths): JourneyState | null {
  if (!existsSync(paths.stateFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(paths.stateFile, 'utf8')) as JourneyState
    if (parsed.schema_version !== 1 || typeof parsed.stepIndex !== 'number') return null
    return parsed
  } catch {
    return null
  }
}

export function saveState(paths: EvidencePaths, state: JourneyState): void {
  writeFileSync(paths.stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

// ---------------------------------------------------------------------------
// 检查流水（崩溃续跑的判定记录；追加式）
// ---------------------------------------------------------------------------

export function appendChecks(paths: EvidencePaths, checks: Array<{ acc: string; phase: string; name: string; ok: boolean | null; detail: string; evidence: string[] }>): void {
  if (checks.length === 0) return
  appendFileSync(paths.checksLogFile, checks.map((c) => JSON.stringify(c)).join('\n') + '\n', { mode: 0o600 })
}

export function readChecksLog(paths: EvidencePaths): Array<{ acc: string; phase: string; name: string; ok: boolean | null; detail: string; evidence: string[] }> {
  if (!existsSync(paths.checksLogFile)) return []
  const out: Array<{ acc: string; phase: string; name: string; ok: boolean | null; detail: string; evidence: string[] }> = []
  try {
    for (const line of readFileSync(paths.checksLogFile, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line) as { acc: string; phase: string; name: string; ok: boolean | null; detail: string; evidence: string[] }
        if (typeof parsed.name === 'string') out.push(parsed)
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 读不到按空 */ }
  return out
}

/**
 * 汇总用 latest-wins：同一检查名在流水里可多次追加（联调修复后重做某步/断点续跑），
 * 退出码与 results/REPORT 一律取**最后一次**记录——失败尝试保留在 checks-log.jsonl
 * 作联调史证，但不让旧红永久钉死续跑轮的汇总。
 */
export function latestChecks(checks: ReturnType<typeof readChecksLog>): ReturnType<typeof readChecksLog> {
  const byKey = new Map<string, ReturnType<typeof readChecksLog>[number]>()
  for (const c of checks) byKey.set(c.name, c)
  return [...byKey.values()]
}

// ---------------------------------------------------------------------------
// handoff / agent 结果文件
// ---------------------------------------------------------------------------

export interface HandoffAction {
  kind: 'eval' | 'cua-click' | 'cua-type' | 'key' | 'navigate'
  /** eval 的 page function 源码（内联，Agent 只复制执行）。 */
  source?: string
  name?: string
  args?: unknown
  text?: string
  key?: string
  url?: string
  expect?: string
  note?: string
}

export interface Handoff {
  step: string
  handoffName: string
  browser: 'zcode-iab'
  url: string
  actions: HandoffAction[]
  inputs: Record<string, string | string[]>
  writeTo: string
  expect: string
}

export interface AgentResult {
  step: string
  status: 'ok' | 'selector_failed' | 'login_required' | 'failed'
  selectorVersion?: string
  pageUrl?: string
  snapshots?: Array<{ at: string; label: string; snapshot: unknown }>
  timeline?: unknown
  extracted?: Record<string, unknown>
  at?: string
}

export function handoffFileFor(paths: EvidencePaths, step: StepDef): string {
  return join(paths.handoffDir, `${step.num}-${step.handoff ?? step.name}.json`)
}

export function agentFileFor(paths: EvidencePaths, step: StepDef): string {
  return join(paths.agentDir, `${step.num}-${step.handoff ?? step.name}.json`)
}

export function writeHandoff(paths: EvidencePaths, step: StepDef, handoff: Handoff): string {
  const file = handoffFileFor(paths, step)
  writeFileSync(file, `${JSON.stringify({ ...handoff, step: step.num, handoffName: step.handoff ?? step.name }, null, 2)}\n`, { mode: 0o600 })
  return file
}

/**
 * Agent 结果文件校验（schema；坏/缺文件返回 null → 调用方判红）。
 * status 必须是四值枚举之一；step 必须与本步一致（防错位文件假绿）。
 */
export function validateAgentResult(raw: unknown, step: StepDef): AgentResult | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.step !== 'string' || r.step !== step.num) return null
  if (r.status !== 'ok' && r.status !== 'selector_failed' && r.status !== 'login_required' && r.status !== 'failed') return null
  const out: AgentResult = {
    step: r.step,
    status: r.status,
    ...(typeof r.selectorVersion === 'string' ? { selectorVersion: r.selectorVersion } : {}),
    ...(typeof r.pageUrl === 'string' ? { pageUrl: r.pageUrl } : {}),
    ...(Array.isArray(r.snapshots) ? { snapshots: r.snapshots as AgentResult['snapshots'] } : {}),
    ...(r.timeline !== undefined ? { timeline: r.timeline } : {}),
    ...(r.extracted && typeof r.extracted === 'object' ? { extracted: r.extracted as Record<string, unknown> } : {}),
    ...(typeof r.at === 'string' ? { at: r.at } : {}),
  }
  return out
}

export function readAgentResult(paths: EvidencePaths, step: StepDef): AgentResult | null {
  const file = agentFileFor(paths, step)
  if (!existsSync(file)) return null
  try {
    return validateAgentResult(JSON.parse(readFileSync(file, 'utf8')), step)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// next 的执行器（脚本步实现经 deps 注入——cli.ts 供给真实实现，单测供给假实现）
// ---------------------------------------------------------------------------

export interface ScriptStepOutcome {
  checks: Array<{ acc: string; phase: string; name: string; ok: boolean | null; detail: string; evidence: string[] }>
  /** 需要更新进 state 的补丁（createdApp / botName / preListApps / fixedBot / instance.started / turnsUsed）。 */
  statePatch?: Partial<Pick<JourneyState, 'createdApp' | 'botName' | 'preListApps' | 'fixedBot' | 'turnsUsed'>> & { instanceStarted?: boolean }
  /** 立即终止并按此码退出（0=跳过后续；1=红；2=前置；3=NEED_USER；5=残留）。 */
  stop?: { exitCode: 0 | 1 | 2 | 3 | 5; needUser?: string; detail: string }
  /** agent 步的 handoff 内容由脚本步邻近逻辑产出时经这里带回（一般不用于 script 步）。 */
  skipTo?: number
}

export interface JourneyDeps {
  /** 脚本步实现：抛 ScriptAbort 时按 stop 语义退出。 */
  runScriptStep(step: StepDef, state: JourneyState, paths: EvidencePaths): Promise<ScriptStepOutcome>
  /** agent 步的 handoff 内容构建（真实实现造 page function 内联源码）。 */
  buildHandoff(step: StepDef, state: JourneyState, paths: EvidencePaths): Handoff
  /**
   * agent 结果的结构化后处理（可选；真实实现在 journey.ts——H01 的专项检查与
   * preListApps 落地）。返回的 checks 追加进流水、statePatch 合并进 state。
   */
  processAgentResult?(
    step: StepDef,
    result: AgentResult,
    state: JourneyState,
  ): { checks?: Array<{ acc: string; phase: string; name: string; ok: boolean | null; detail: string; evidence: string[] }>; statePatch?: Partial<Pick<JourneyState, 'preListApps' | 'fixedBot'>> } | null
  /** 旅程收尾（step 21 之后或 stop 时）：写 results.json / REPORT.md。 */
  finalize(state: JourneyState, paths: EvidencePaths, exitCode: number, needUser: string | null): Promise<void>
}

export interface NextOutcome {
  exitCode: 0 | 1 | 2 | 3 | 4 | 5
  handoffFile: string | null
  agentFile: string | null
  detail: string
}

/** created-app.json（步骤 8 写、任何崩溃后的清理凭据）。 */
export function writeCreatedApp(paths: EvidencePaths, record: CreatedAppRecord): void {
  writeFileSync(paths.createdAppFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
}

export function readCreatedApp(paths: EvidencePaths): CreatedAppRecord | null {
  if (!existsSync(paths.createdAppFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(paths.createdAppFile, 'utf8')) as CreatedAppRecord
    if (typeof parsed.appId === 'string' && typeof parsed.marker === 'string') return parsed
    return null
  } catch {
    return null
  }
}

/** `cleanup` 子命令入口：建目录骨架 + 读清理凭据（缺/坏返回 null）。 */
export function initEvidenceForCleanup(paths: EvidencePaths): CreatedAppRecord | null {
  ensureEvidenceDirs(paths)
  return readCreatedApp(paths)
}

/**
 * `next`：从游标执行到下一个 handoff 或旅程结束。每步推进即存 state（崩溃续跑）。
 * - script 步：deps.runScriptStep → 记 checks → 推进；stop 语义直接落退出码。
 * - agent 步：handoff 已写且结果文件合法 → 记 checks（ok=文件 status==='ok'）→ 推进；
 *   否则写 handoff 退 4（结果文件缺失/坏 → 只在结果文件存在但坏时判红——缺失时本轮
 *   还没做，等 Agent）。
 */
export async function nextStep(paths: EvidencePaths, deps: JourneyDeps): Promise<NextOutcome> {
  ensureEvidenceDirs(paths)
  let state = loadState(paths)
  if (!state) {
    return { exitCode: 2, handoffFile: null, agentFile: null, detail: 'state.json 不存在——先跑 preflight 子命令建 run' }
  }
  while (state.stepIndex < STEP_SEQUENCE.length) {
    const step = STEP_SEQUENCE[state.stepIndex]!
    if (step.kind === 'script') {
      let outcome: ScriptStepOutcome
      try {
        outcome = await deps.runScriptStep(step, state, paths)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        await deps.finalize(state, paths, 1, null)
        return { exitCode: 1, handoffFile: null, agentFile: null, detail: `脚本步 ${step.num}-${step.name} 异常：${detail}` }
      }
      appendChecks(paths, outcome.checks)
      if (outcome.statePatch) {
        state = {
          ...state,
          ...(outcome.statePatch.createdApp !== undefined ? { createdApp: outcome.statePatch.createdApp } : {}),
          ...(outcome.statePatch.botName !== undefined ? { botName: outcome.statePatch.botName } : {}),
          ...(outcome.statePatch.preListApps !== undefined ? { preListApps: outcome.statePatch.preListApps } : {}),
          ...(outcome.statePatch.fixedBot !== undefined ? { fixedBot: outcome.statePatch.fixedBot } : {}),
          ...(outcome.statePatch.turnsUsed !== undefined ? { turnsUsed: outcome.statePatch.turnsUsed } : {}),
          ...(outcome.statePatch.instanceStarted !== undefined
            ? { instance: { ...state.instance, started: outcome.statePatch.instanceStarted } }
            : {}),
        }
      }
      state.stepIndex += 1
      saveState(paths, state)
      if (outcome.stop) {
        await deps.finalize(state, paths, outcome.stop.exitCode, outcome.stop.needUser ?? null)
        return {
          exitCode: outcome.stop.exitCode,
          handoffFile: null,
          agentFile: null,
          detail: outcome.stop.needUser ? `${outcome.stop.needUser}：${outcome.stop.detail}` : outcome.stop.detail,
        }
      }
      continue
    }
    // agent 步
    const handoffFile = handoffFileFor(paths, step)
    const agentFile = agentFileFor(paths, step)
    if (!existsSync(handoffFile)) {
      const handoff = deps.buildHandoff(step, state, paths)
      writeHandoff(paths, step, handoff)
      return { exitCode: 4, handoffFile, agentFile, detail: `已写出 handoff（${step.num}-${step.name}），等 Agent 结果文件：${agentFile}` }
    }
    const result = readAgentResult(paths, step)
    if (!result) {
      if (existsSync(agentFile)) {
        // 结果文件存在但 schema 不合法 → 判红（假绿洞），继续走完让报告如实反映。
        appendChecks(paths, [{
          acc: step.num === '14' || step.num === '16' ? 'ACC-06' : 'ACC-07',
          phase: step.num,
          name: `agent_result_invalid:${step.name}`,
          ok: false,
          detail: `结果文件 schema 不合法或 step 不匹配：${agentFile}`,
          evidence: [agentFile],
        }])
        state.stepIndex += 1
        state.agentSteps[step.num] = 'failed'
        saveState(paths, state)
        continue
      }
      // 还没做：重新写 handoff（内容可能因 state 变化而变）退 4。
      const handoff = deps.buildHandoff(step, state, paths)
      writeHandoff(paths, step, handoff)
      return { exitCode: 4, handoffFile, agentFile, detail: `等 Agent 做 ${step.num}-${step.name}，结果文件：${agentFile}` }
    }
    const ok = result.status === 'ok'
    appendChecks(paths, [{
      acc: step.num === '14' || step.num === '16' ? 'ACC-06' : 'ACC-01',
      phase: step.num,
      name: `agent_step_${step.name}`,
      ok,
      detail: ok ? `Agent 完成 ${step.name}` : `Agent 步未成功：status=${result.status}`,
      evidence: [agentFile],
    }])
    state.agentSteps[step.num] = result.status
    // 结构化后处理（H01 专项检查与 preListApps 由 journey 提供；login_required 先于它短路）。
    if (deps.processAgentResult && result.status !== 'login_required') {
      const extra = deps.processAgentResult(step, result, state)
      if (extra?.checks?.length) appendChecks(paths, extra.checks)
      if (extra?.statePatch) {
        state = {
          ...state,
          ...(extra.statePatch.preListApps !== undefined ? { preListApps: extra.statePatch.preListApps } : {}),
          ...(extra.statePatch.fixedBot !== undefined ? { fixedBot: extra.statePatch.fixedBot } : {}),
        }
      }
    }
    if (result.status === 'login_required') {
      state.stepIndex += 1
      saveState(paths, state)
      await deps.finalize(state, paths, 3, `iab_feishu_login（步骤 ${step.num}-${step.name} 报 login_required）`)
      return { exitCode: 3, handoffFile: null, agentFile, detail: `NEED_USER:iab_feishu_login（${step.num}-${step.name}）——飞书网页版登录态过期，请用户在 ZCode 浏览器登录后重跑 next` }
    }
    state.stepIndex += 1
    saveState(paths, state)
  }
  // 游标走完：汇总退出码（红=任何检查非 true；全绿=0；汇总取 latest-wins，见 latestChecks）。
  const checks = latestChecks(readChecksLog(paths))
  const red = checks.filter((c) => c.ok !== true)
  const exitCode = red.length > 0 ? 1 : 0
  await deps.finalize(state, paths, exitCode, null)
  return {
    exitCode,
    handoffFile: null,
    agentFile: null,
    detail: red.length > 0 ? `旅程走完但有 ${red.length} 条检查未过：${red.map((c) => c.name).join('、')}` : `旅程走完，${checks.length} 条检查全绿`,
  }
}

/** `abort`：停实例、报残留；清理未完成退 5。 */
export async function abortJourney(paths: EvidencePaths, deps: Pick<JourneyDeps, 'finalize'>): Promise<NextOutcome> {
  const state = loadState(paths)
  if (!state) return { exitCode: 2, handoffFile: null, agentFile: null, detail: 'state.json 不存在——没有可中止的 run' }
  const created = readCreatedApp(paths)
  const residual = created ? [{ id: created.appId, name: created.name }] : []
  await deps.finalize(state, paths, residual.length > 0 ? 5 : 0, null)
  return {
    exitCode: residual.length > 0 ? 5 : 0,
    handoffFile: null,
    agentFile: null,
    detail: residual.length > 0
      ? `已中止。带标记应用仍残留：${created!.name}（${created!.appId}）——用 cleanup 子命令择日清理`
      : '已中止，无残留带标记应用',
  }
}
