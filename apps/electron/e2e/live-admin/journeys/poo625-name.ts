// POO-625 设置·个人信息「姓名」跟随当前空间 — staging 真机验收旅程（NM-01..07）。
// 复用 user-settings.ts 的选择器/文案面与 USET-04 的统一姓名格配方
// （readStableActiveNameInput / setActiveNameThroughUi 语义在此按同型实现，
// 原函数是 user-settings.ts 的模块私有件）。
//
// 共享 helper 抽取待办（P2 遗留，2026-12-30 审查记录）：本文件约 250 行与
// user-settings.ts 同型（页面助手/统一姓名格读写/保存等待），且已出现漂移——
// 本文件保存等待 15s vs user-settings 10s、基线轮询 12s vs 10s。本轮按审查
// 范围不抽共享库；下次两文件同时改动时收口成一个共享模块。
//
// 用法（仓库根，实例先 launch.ts 起好、login.ts 登好）：
//   bun apps/electron/e2e/live-admin/journeys/poo625-name.ts run \
//     --scenario nm01..nm07 --instance <N> --instance-root <根> \
//     --evidence-dir <工作树之外目录> [--project-id <会话项目 ID>] \
//     [--rename-to <IDNT625 前缀新名>] [--space-name <企业空间名>] \
//     [--space-name-2 <第二个企业空间名>] [--turn-timeout-ms <毫秒>]
//
// 场景与参数：
//   nm01 — 个人空间语境（--project-id 指个人空间项目；无则真实会话步 not_run）
//   nm02 — 企业空间语境（--space-name + --project-id + --rename-to）
//   nm03 — 切换空间姓名格跟随（--space-name [+ --space-name-2]）
//   nm04 — 无企业空间账号（无需参数）
//   nm05 — 账号卡只剩头像+手机号+账号编号；头像上传走系统文件框（osascript 驱动）
//   nm06 — 清空/超长/失败保存（--space personal|enterprise，缺省 personal）
//   nm07 — 旧「在企业空间中的姓名」列表与空态卡退役
//
// 纪律：改名前后读原值并还原；证据落 --evidence-dir；verdict 四值
// passed/failed/not_run/not_applicable_on_this_build；宁可 not_run 不伪造。
// 改名前置=基线已捕获且当前语境 label 与捕获时一致（基线空串不改名）；
// 还原未确认（还原步 failed，或 not_run 且数据可能已动）→ 进程退出码 3；
// SIGINT/SIGTERM 先尽力还原（姓名+黑洞夹具）再退出，还原失败退出码 3。

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execSync, spawn, spawnSync } from 'node:child_process'
import {
  clickSelector,
  evaluate,
  redactSecrets,
  screenshot,
  sleep,
  type CdpSession,
} from '../cdp.ts'
import { assertOutsideRepo, LiveAdminError, type SessionInfo } from '../launch.ts'
import {
  connectMain,
  defaultRepoRoot,
  ensureDir,
  readSessionPointer,
  readThread,
  sendMessage,
  turnFailed,
  typeComposer,
  waitTurnEnd,
  writePrivateJson,
  currentSessionId,
  TURN_TIMEOUT_MS,
  enterProject,
  startNewSession,
  type SessionPointer,
} from './apps-refactor-lib.ts'
import { goHome } from './apps-refactor-space-lib.ts'
import {
  askNameMessage,
  loadLocaleBundle,
  localeRaw,
  interpolate,
  PAGE_ANCHOR_SELECTOR,
  type LocaleBundle,
} from './user-settings.ts'

const LOG_PREFIX = '[poo625-name]'
const STAGING_HOSTNAME = 'staging.admin.z-h-ai.com'

type Verdict = 'passed' | 'failed' | 'not_run' | 'not_applicable_on_this_build'

interface StepOutcome {
  name: string
  verdict: Verdict
  passed: boolean
  code?: string
  note?: string
  elapsed_seconds?: number
  [key: string]: unknown
}

interface RunContext {
  main: CdpSession
  bundle: LocaleBundle
  dir: string
  instanceDir: string
  scenario: string
  projectId: string | null
  renameTo: string | null
  spaceName: string | null
  spaceName2: string | null
  turnTimeoutMs: number
  steps: Record<string, StepOutcome>
  summary: Record<string, unknown>
  /** 还原未确认的问题清单（还原步失败/夹具还原失败/信号还原失败）；非空 → 进程退出码 3。 */
  restoreIssues: string[]
  persist: () => void
}

function log(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

async function runStep(
  ctx: RunContext,
  name: string,
  fn: (stepDir: string) => Promise<Omit<StepOutcome, 'name' | 'passed' | 'elapsed_seconds'> & { verdict: Verdict }>,
): Promise<boolean> {
  const stepDir = join(ctx.dir, 'steps', name)
  ensureDir(stepDir)
  const start = Date.now()
  log(`步骤 ${name} 开始`)
  let outcome: StepOutcome
  try {
    const fields = await fn(stepDir)
    outcome = { ...fields, name, passed: fields.verdict === 'passed' }
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    await shot(ctx, name, 'step-error').catch(() => undefined)
    outcome = { name, verdict: 'failed', passed: false, code: 'STEP_ERROR', error: message }
  }
  outcome.elapsed_seconds = Math.round((Date.now() - start) / 1000)
  ctx.steps[name] = outcome
  writePrivateJson(join(stepDir, 'result.json'), outcome)
  ctx.persist()
  log(`步骤 ${name} ${outcome.verdict.toUpperCase()}${outcome.code ? `（${outcome.code}）` : ''}`)
  return outcome.verdict === 'passed'
}

async function shot(ctx: RunContext, stepName: string, label: string): Promise<string | null> {
  const dir = join(ctx.dir, 'shots')
  ensureDir(dir)
  const file = join(dir, `${stepName}-${label}.png`)
  try {
    await screenshot(ctx.main, file)
    return file
  } catch (error) {
    log(`截图失败 ${stepName}-${label}：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120)}`)
    return null
  }
}

function requireKey(bundle: LocaleBundle, key: string): string {
  const value = localeRaw(bundle, key)
  if (value === null) throw new LiveAdminError('LOCALE_KEY_MISSING', `locale 键缺失：${key}`, 1)
  return value
}

// ------------------------------------------------------------------ 页面助手

const SURFACE = '[data-testid="settings-tab-surface"]'
const NAME_INPUT = `${SURFACE} [data-testid="profile-name-input"]`
const NAME_SAVE = `${SURFACE} [data-testid="profile-name-save"]`
const NAME_ERROR = `${SURFACE} [data-testid="profile-name-error"]`
const ACCOUNT_MENU = '[data-testid="topbar-account"]'
const ACCOUNT_SETTINGS = '[data-testid="topbar-account-settings"]'
const SPACE_SWITCHER = '[data-testid="product-space-switcher"]'
const SPACE_ITEM = '[data-testid="product-space-item"]'
const SPACE_CURRENT = '[data-testid="product-space-current-label"]'
const SWITCH_DIALOG = '[data-testid="product-space-switch-dialog"]'
const HOME_TITLE = '[data-testid="home-directory-title"]'

const visibleExpression = (selector: string): string => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)})
  if (!el) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0
})()`

async function waitForVisible(main: CdpSession, selector: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await evaluate<boolean>(main, visibleExpression(selector)).catch(() => false)) return true
    if (Date.now() >= deadline) return false
    await sleep(300)
  }
}

async function waitForVisibleGone(main: CdpSession, selector: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await evaluate<boolean>(main, visibleExpression(selector)).catch(() => false))) return true
    if (Date.now() >= deadline) return false
    await sleep(400)
  }
}

async function pressEscape(main: CdpSession): Promise<void> {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }, main.sessionId)
  await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, main.sessionId)
  await sleep(600)
}

/** 聚焦并全选输入框现有内容（el.select()；cmd+A 键击在 mac 上无效）。 */
async function focusAndSelect(main: CdpSession, selector: string): Promise<boolean> {
  return evaluate<boolean>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    el.focus()
    if (typeof el.select === 'function') el.select()
    return document.activeElement === el
  })()`)
}

/** 替换输入框值：点击聚焦 → el.select() 全选 → Input.insertText（替换选区）。 */
async function replaceInputValue(ctx: RunContext, selector: string, text: string): Promise<void> {
  await clickSelector(ctx.main, selector, 15_000)
  if (!(await focusAndSelect(ctx.main, selector))) {
    throw new LiveAdminError('INPUT_NOT_FOUND', `输入框不在：${selector}`, 1)
  }
  await ctx.main.cdp.send('Input.insertText', { text }, ctx.main.sessionId)
  await sleep(400)
  const value = await evaluate<string>(ctx.main, `((document.querySelector(${JSON.stringify(selector)})?.value) ?? '')`)
  if (value !== text) {
    throw new LiveAdminError('INPUT_VALUE_MISMATCH', `输入框替换后值不符（期望 ${text.length} 字，实际 ${value.length} 字）：${selector}`, 1)
  }
}

/** 清空输入框：el.select() 全选后发真实 Backspace。 */
async function clearInput(ctx: RunContext, selector: string): Promise<void> {
  await clickSelector(ctx.main, selector, 15_000)
  if (!(await focusAndSelect(ctx.main, selector))) {
    throw new LiveAdminError('INPUT_NOT_FOUND', `输入框不在：${selector}`, 1)
  }
  const key = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }, ctx.main.sessionId)
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, ctx.main.sessionId)
  await sleep(400)
}

async function scrollIntoViewSelector(ctx: RunContext, selector: string): Promise<void> {
  await evaluate(ctx.main, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); return true })()`).catch(() => undefined)
  await sleep(400)
}

// ------------------------------------------------------------------ 设置页与姓名格（POO-625 统一格）

/** 打开（或聚焦）设置页签并落在指定分类，等懒加载锚点出现（与 user-settings 同一条事件通道）。 */
async function openSettingsPage(ctx: RunContext, subpage: string): Promise<void> {
  const already = await evaluate<boolean>(ctx.main, `(() => {
    const surface = document.querySelector(${JSON.stringify(SURFACE)})
    return Boolean(surface) && surface.getAttribute('data-subpage') === ${JSON.stringify(subpage)}
  })()`).catch(() => false)
  if (!already) {
    await evaluate(ctx.main, `(() => {
      window.dispatchEvent(new CustomEvent('polo-ai-global-settings', { detail: { subpage: ${JSON.stringify(subpage)}, intent: 'open' } }))
      return true
    })()`)
  }
  const subpageSeen = await waitForVisible(ctx.main, `${SURFACE}[data-subpage="${subpage}"]`, 30_000)
  if (!subpageSeen) {
    throw new LiveAdminError('SETTINGS_TAB_NOT_ON_PROFILE', `设置页签没有落在 ${subpage}`, 1)
  }
  const anchor = PAGE_ANCHOR_SELECTOR[subpage]
  if (anchor) {
    const anchorSeen = await waitForVisible(ctx.main, anchor, 30_000)
    if (!anchorSeen) throw new LiveAdminError('PAGE_ANCHOR_TIMEOUT', `页面锚点没出现：${anchor}`, 1)
  }
  await sleep(600)
}

/** 头像菜单 →「设置」真实点击进个人信息（每场景第一跳用它，走用户路径）。 */
async function openSettingsViaMenu(ctx: RunContext): Promise<void> {
  await goHome(ctx.main)
  await clickSelector(ctx.main, ACCOUNT_MENU, 15_000)
  const itemVisible = await waitForVisible(ctx.main, ACCOUNT_SETTINGS, 15_000)
  if (!itemVisible) throw new LiveAdminError('ACCOUNT_MENU_SETTINGS_MISSING', '账号菜单里没有「设置」入口', 1)
  await clickSelector(ctx.main, ACCOUNT_SETTINGS, 15_000)
  await openSettingsPage(ctx, 'profile')
}

/** 读统一姓名格读数（label/hint/value/error/save/input 数与落位）。 */
interface NameFieldFacts {
  present: boolean
  label: string
  hint: string
  value: string | null
  value_length: number | null
  save_visible: boolean
  error: string | null
  error_in_section: boolean | null
  input_in_section: boolean | null
  input_destructive: boolean | null
  input_count: number
}

async function readNameFacts(ctx: RunContext): Promise<NameFieldFacts> {
  return evaluate<NameFieldFacts>(ctx.main, `(() => {
    const surface = document.querySelector(${JSON.stringify(SURFACE)})
    if (!surface) return { present: false, label: '', hint: '', value: null, value_length: null, save_visible: false, error: null, error_in_section: null, input_in_section: null, input_destructive: null, input_count: 0 }
    const input = surface.querySelector('[data-testid="profile-name-input"]')
    const label = surface.querySelector('[data-testid="profile-name-label"]')
    const hintEl = label && label.nextElementSibling ? label.nextElementSibling : null
    const save = surface.querySelector('[data-testid="profile-name-save"]')
    const err = surface.querySelector('[data-testid="profile-name-error"]')
    const section = input ? input.closest('[data-testid="profile-name-section"]') : null
    const saveRect = save ? save.getBoundingClientRect() : null
    return {
      present: Boolean(input),
      label: ((label && label.textContent) || '').trim(),
      hint: ((hintEl && hintEl.textContent) || '').trim(),
      value: input ? input.value : null,
      value_length: input ? input.value.length : null,
      save_visible: Boolean(save && saveRect && saveRect.width > 0 && saveRect.height > 0),
      error: err ? ((err.textContent) || '').trim() : null,
      error_in_section: err ? Boolean(err.closest('[data-testid="profile-name-section"]')) : null,
      input_in_section: input ? Boolean(section) : null,
      input_destructive: input ? /border-destructive/.test(input.className || '') : null,
      input_count: surface.querySelectorAll('[data-testid="profile-name-input"]').length,
    }
  })()`)
}

/** 读统一姓名格的当前值，读数稳定（连续两次相同）后才返回。 */
async function readActiveNameInput(ctx: RunContext): Promise<string> {
  return evaluate<string>(ctx.main, `((document.querySelector(${JSON.stringify(NAME_INPUT)}) || {}).value) || ''`)
}

/**
 * 读统一姓名格且读数稳定后才返回：至少读 3 次、时间跨度至少 1.5 秒且末两次
 * 相同（staging 慢时页面挂载/回填可能晚于 openSettingsPage 的固定窗口，立即
 * 读会拿到半空基线，restore 据此还原就会丢原姓名）。超时上限 12 秒，超时抛错。
 */
async function readStableActiveNameInput(ctx: RunContext, timeoutMs = 12_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  const startedAt = Date.now()
  let reads = 1
  let prev = await readActiveNameInput(ctx)
  for (;;) {
    if (Date.now() >= deadline) {
      throw new LiveAdminError('NAME_BASELINE_UNSTABLE', `姓名基线读数不稳定（${timeoutMs / 1000} 秒内未收敛到稳定读数，共读 ${reads} 次）`, 1)
    }
    await sleep(300)
    const next = await readActiveNameInput(ctx)
    reads++
    if (next === prev && reads >= 3 && Date.now() - startedAt >= 1_500) return next
    prev = next
  }
}

/**
 * 把当前空间姓名改为指定值（统一格 + 保存钮；语义同 user-settings 的
 * setActiveNameThroughUi）：填值 → 需要时点保存 → 成功=保存钮消失；被拒
 * （profile-name-error）或 15 秒未完成则抛错（错误文案留在页面，调用方可读）。
 */
async function setActiveNameThroughUi(ctx: RunContext, value: string): Promise<void> {
  await scrollIntoViewSelector(ctx, NAME_INPUT)
  await replaceInputValue(ctx, NAME_INPUT, value)
  if (!(await evaluate<boolean>(ctx.main, visibleExpression(NAME_SAVE)).catch(() => false))) return
  await clickSelector(ctx.main, NAME_SAVE, 10_000)
  const deadline = Date.now() + 15_000
  for (;;) {
    if (await evaluate<boolean>(ctx.main, visibleExpression(NAME_ERROR)).catch(() => false)) {
      throw new LiveAdminError('INPUT_VALUE_MISMATCH', '姓名保存被拒（profile-name-error 出现）', 1)
    }
    if (!(await evaluate<boolean>(ctx.main, visibleExpression(NAME_SAVE)).catch(() => false))) return
    if (Date.now() >= deadline) {
      throw new LiveAdminError('INPUT_VALUE_MISMATCH', '姓名保存未完成（保存钮 15 秒未消失）', 1)
    }
    await sleep(400)
  }
}

// ------------------------------------------------------------------ 改名前置与还原登记（审查 P0/P1 修复）

/** 有效姓名基线：捕获时的值 + 捕获时的语境 label（两者都非空串）。 */
interface NameBaseline {
  value: string
  label: string
}

/**
 * 捕获当前语境姓名基线：读数稳定后连同当前 label 一起落档。以下任一不成立
 * 返回 null（基线无效，后续改名/还原一律不执行）：form 不在场、label 为空串、
 * 期望 label 已知但不符、当前值为空串（半挂载/产品异常不能作为还原依据）。
 */
async function captureNameBaseline(ctx: RunContext, expectedLabel: string | null): Promise<NameBaseline | null> {
  const stable = await readStableActiveNameInput(ctx)
  const facts = await readNameFacts(ctx)
  if (!facts.present || facts.input_count !== 1) return null
  if (facts.label === '') return null
  if (expectedLabel !== null && facts.label !== expectedLabel) return null
  if (stable === '') return null
  return { value: stable, label: facts.label }
}

/**
 * 写值前置校验（审查 P1-1）：基线在场且当前语境 label 与基线捕获时一致，
 * 才允许往姓名格里写值；不成立时绝不写，交调用方按 not_run/failed 记录。
 * 成功分支带回基线（类型收窄，登记信号还原时直接用）。
 */
async function renamePreconditions(ctx: RunContext, baseline: NameBaseline | null, action: string): Promise<{ ok: true; baseline: NameBaseline } | { ok: false; code: string; note: string; facts: NameFieldFacts }> {
  if (baseline === null) {
    const facts = await readNameFacts(ctx)
    return { ok: false, code: 'BASELINE_MISSING', note: `${action}：无有效基线（未捕获/label 不符/空串）——按纪律不写姓名`, facts }
  }
  const facts = await readNameFacts(ctx)
  if (facts.label !== baseline.label) {
    return { ok: false, code: 'LABEL_CONTEXT_CHANGED', note: `${action}：当前语境 label=${facts.label || '(空)'} 与基线捕获时 label=${baseline.label} 不一致——按纪律不写姓名`, facts }
  }
  return { ok: true, baseline }
}

// 信号兜底（审查 P1-2，先例 apps-refactor-space-lib.ts installRestoreSignalHandlers）：
// 改名保存成功后登记待还原项，还原确认后清除；SIGINT/SIGTERM 先尽力还原再退出。
let pendingNameRestore: { ctx: RunContext; baseline: NameBaseline } | null = null
// 黑洞夹具（nm06 network-failure-save）进行中登记：信号路径同步还原 config.json。
let pendingConfigFixture: { file: string; original: string; originalAdminUrl: unknown } | null = null

/** 信号路径上的姓名还原（尽力而为）：回设置页→前置校验→写回基线值→回读确认。 */
async function restorePendingNameOnSignal(): Promise<boolean> {
  const pending = pendingNameRestore
  if (!pending) return true
  pendingNameRestore = null
  try {
    await openSettingsPage(pending.ctx, 'profile')
    const pre = await renamePreconditions(pending.ctx, pending.baseline, 'signal-restore')
    if (!pre.ok) {
      log(`信号还原姓名前置不成立：${pre.code} ${pre.note}`)
      return false
    }
    await setActiveNameThroughUi(pending.ctx, pending.baseline.value)
    const after = await readNameFacts(pending.ctx)
    return after.value === pending.baseline.value
  } catch (error) {
    log(`信号还原姓名失败：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200)}`)
    return false
  }
}

/** 信号路径上的黑洞夹具还原（同步）：原字节写回并回读校验。 */
function restoreConfigFixtureOnSignal(): boolean {
  const fixture = pendingConfigFixture
  if (!fixture) return true
  try {
    writeFileSync(fixture.file, fixture.original, { mode: 0o600 })
    pendingConfigFixture = null
    return readFileSync(fixture.file, 'utf8') === fixture.original
  } catch {
    return false
  }
}

/**
 * 装信号处理器：SIGINT/SIGTERM 时先同步还原黑洞夹具，再尽力经 UI 还原姓名
 * （45 秒上限），然后退出——还原完成 130/143，还原失败/超时 3（不静默）。
 * 返回 dispose（移除监听；幂等）。
 */
function installSignalRestoreHandlers(summary: Record<string, unknown>, persist: () => void, cdpClosed: () => boolean): () => void {
  const handler = (signal: NodeJS.Signals): void => {
    log(`收到 ${signal}：先尽力还原再退出`)
    const fixtureOk = restoreConfigFixtureOnSignal()
    const exitAfterRestore = (nameOk: boolean): void => {
      const ok = nameOk && fixtureOk
      summary.status = ok ? `signal-restored-${signal}` : 'signal-restore-failed'
      const issues: string[] = []
      if (!nameOk) issues.push('姓名还原未确认')
      if (!fixtureOk) issues.push('黑洞夹具（config.json）还原未确认')
      if (issues.length > 0) summary.restore_issues = issues
      persist()
      log(`信号还原${ok ? '完成' : `失败（${issues.join('；')}）`}，退出码 ${ok ? (signal === 'SIGINT' ? 130 : 143) : 3}`)
      process.exit(ok ? (signal === 'SIGINT' ? 130 : 143) : 3)
    }
    if (cdpClosed()) {
      exitAfterRestore(!pendingNameRestore)
      return
    }
    const timeout = setTimeout(() => {
      log('信号还原超时（45 秒）')
      summary.status = 'signal-restore-timeout'
      summary.restore_issues = ['信号还原 45 秒未完成']
      persist()
      process.exit(3)
    }, 45_000)
    restorePendingNameOnSignal()
      .then(exitAfterRestore)
      .catch(() => exitAfterRestore(false))
  }
  process.on('SIGINT', handler)
  process.on('SIGTERM', handler)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    process.off('SIGINT', handler)
    process.off('SIGTERM', handler)
  }
}

/**
 * 黑洞夹具还原（审查 P1-5）：先试 JSON 解析改回 adminUrl；解析不动（可能半截
 * 写坏）就把原字节写回。写后回读校验，不符/写失败返回 ok=false（调用方记还原
 * 问题并抛错——进程退出码 3）。
 */
function restoreConfigFixture(file: string, original: string, originalAdminUrl: unknown): { ok: boolean; detail: string } {
  try {
    let target: string
    let mode: 'parsed' | 'raw'
    try {
      const current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      if (originalAdminUrl === undefined) delete current['adminUrl']
      else current['adminUrl'] = originalAdminUrl
      target = JSON.stringify(current, null, 2)
      mode = 'parsed'
    } catch {
      target = original
      mode = 'raw'
    }
    writeFileSync(file, target, { mode: 0o600 })
    const roundTrip = readFileSync(file, 'utf8')
    if (roundTrip !== target) {
      return { ok: false, detail: `写后回读不符（mode=${mode}）` }
    }
    return { ok: true, detail: mode === 'raw' ? '现文件解析不动 → 原字节写回+回读一致' : 'adminUrl 已改回+回读一致' }
  } catch (error) {
    return { ok: false, detail: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200) }
  }
}

/** 给实例主进程发两次 Escape（osascript key code 53）：文件框里可能开着「前往
 * 文件夹」浮层——一次 Esc 只收浮层，第二次才收掉文件框本身（2026-12-30 实例
 * 6252 实证：单次 Esc 收不干净会把开着的框留给后续步骤/下一轮运行，吃掉下一次
 * 点击）（审查 P1-4）。 */
function sendEscapeToPid(pid: number): { ok: boolean; stderr: string } {
  const script = [
    'tell application "System Events"',
    `  set frontmost of (first process whose unix id is ${pid}) to true`,
    '  delay 0.5',
    '  key code 53',
    '  delay 0.6',
    '  key code 53',
    'end tell',
  ].join('\n')
  try {
    const result = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 10_000 })
    if (result.status === 0) return { ok: true, stderr: '' }
    return { ok: false, stderr: ((result.stderr ?? '') as string).slice(0, 300) || `osascript exit ${result.status}` }
  } catch (error) {
    return { ok: false, stderr: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300) }
  }
}

// ------------------------------------------------------------------ 空间切换

/** 读顶栏当前空间名（product-space-current-label 的文本）。 */
async function currentSpaceName(main: CdpSession): Promise<string | null> {
  return evaluate<string | null>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(SPACE_CURRENT)})
    return el ? ((el.textContent) || '').trim() : null
  })()`)
}

interface SpaceItemReading {
  kind: string
  name: string
  active: boolean
}

const readItemsExpression = `(() => {
  return Array.from(document.querySelectorAll(${JSON.stringify(SPACE_ITEM)})).map((el) => ({
    kind: el.getAttribute('data-space-kind') || '',
    name: el.getAttribute('data-space-name') || '',
    active: el.getAttribute('data-active') === 'true',
  }))
})()`

/** 发一个方向键/回车（CDP 键击；菜单键盘导航走真实焦点系统）。 */
async function menuKey(ctx: RunContext, key: string, code: string, vk: number): Promise<void> {
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk }, ctx.main.sessionId)
  await ctx.main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }, ctx.main.sessionId)
  await sleep(350)
}

/**
 * 键盘打开账号菜单的空间子菜单（合成鼠标点击 Radix 子菜单项不触发选择——
 * 2026-12-30 实例 6251 实证：子菜单收起、菜单不关、空间不变；方向键+Enter
 * 走真实焦点系统稳定触发）：ArrowDown 到「切换空间」触发项，ArrowRight 展开。
 */
async function openSpaceSubmenuViaKeyboard(ctx: RunContext): Promise<void> {
  await clickSelector(ctx.main, ACCOUNT_MENU, 15_000)
  const triggerVisible = await waitForVisible(ctx.main, SPACE_SWITCHER, 10_000)
  if (!triggerVisible) throw new LiveAdminError('SPACE_SWITCHER_MISSING', '账号菜单里没有空间切换子项', 1)
  for (let i = 0; i < 16; i++) {
    const testid = await evaluate<string>(ctx.main, `((document.activeElement||{}).getAttribute && document.activeElement.getAttribute('data-testid')) || ''`).catch(() => '')
    if (testid === 'product-space-switcher') {
      await menuKey(ctx, 'ArrowRight', 'ArrowRight', 39)
      await sleep(700)
      return
    }
    await menuKey(ctx, 'ArrowDown', 'ArrowDown', 40)
  }
  await pressEscape(ctx.main)
  await pressEscape(ctx.main)
  throw new LiveAdminError('SPACE_SWITCHER_NOT_FOCUSED', '方向键没能把焦点移到「切换空间」触发项', 1)
}

/** 键盘打开空间子菜单后读全部空间项（DOM 全量，不点击）。 */
async function readSpaceItems(ctx: RunContext): Promise<SpaceItemReading[]> {
  try {
    await openSpaceSubmenuViaKeyboard(ctx)
    return await evaluate<SpaceItemReading[]>(ctx.main, readItemsExpression)
  } finally {
    await pressEscape(ctx.main)
    await pressEscape(ctx.main)
    await sleep(400)
  }
}

/**
 * 切到指定空间：kind='personal' 按 data-space-kind 找；enterprise 按
 * data-space-name 找。子菜单保持键盘导航：ArrowDown 到目标项后 Enter，
 * 等切换对话框收场、顶栏当前空间名变成目标。
 */
async function switchToSpace(ctx: RunContext, target: { kind: 'personal' | 'enterprise'; name?: string }, timeoutMs = 180_000): Promise<string> {
  const before = await currentSpaceName(ctx.main).catch(() => null)
  // 预清理：上一轮中断留下的切换确认框（有执行中任务时出现）先取消，防菜单被遮。
  const leftoverDialog = await evaluate<boolean>(ctx.main, visibleExpression(SWITCH_DIALOG)).catch(() => false)
  if (leftoverDialog) {
    await clickSelector(ctx.main, '[data-testid="product-space-cancel-switch"]', 10_000).catch(() => undefined)
    await waitForVisibleGone(ctx.main, SWITCH_DIALOG, 30_000).catch(() => undefined)
    await sleep(800)
  }
  await openSpaceSubmenuViaKeyboard(ctx)
  const items = await evaluate<SpaceItemReading[]>(ctx.main, readItemsExpression).catch(() => [])
  const wanted = items.find((item) => item.kind === target.kind
    && (target.name === undefined || target.name === null || item.name === target.name))
  if (!wanted) {
    await pressEscape(ctx.main)
    await pressEscape(ctx.main)
    throw new LiveAdminError('SPACE_ITEM_MISSING', `空间子菜单里没有目标项（kind=${target.kind} name=${target.name ?? '(任意)'}）；子菜单项读数=${JSON.stringify(items)}`, 1)
  }
  const targetName = wanted.name
  if (!wanted.active) {
    // 键盘把焦点移到目标项（activeElement 的 kind+name 对上为止），再 Enter。
    let focused = ''
    for (let i = 0; i < 12; i++) {
      focused = await evaluate<string>(ctx.main, `(() => {
        const el = document.activeElement
        if (!el) return ''
        return (el.getAttribute('data-space-kind') || '') + ':' + (el.getAttribute('data-space-name') || '')
      })()`).catch(() => '')
      if (focused === `${target.kind}:${targetName}`) break
      await menuKey(ctx, 'ArrowDown', 'ArrowDown', 40)
    }
    if (focused !== `${target.kind}:${targetName}`) {
      await pressEscape(ctx.main)
      await pressEscape(ctx.main)
      throw new LiveAdminError('SPACE_ITEM_NOT_FOCUSED', `方向键没能聚焦目标空间项（聚焦读数=${focused || '(空)'}）`, 1)
    }
    await menuKey(ctx, 'Enter', 'Enter', 13)
    // 等切换收场：目标空间有执行中任务时出「停止并切换」确认框，代点确认。
    const deadline = Date.now() + timeoutMs
    let confirmed = false
    for (;;) {
      const confirmVisible = await evaluate<boolean>(ctx.main, visibleExpression('[data-testid="product-space-stop-and-switch"]')).catch(() => false)
      if (confirmVisible && !confirmed) {
        await clickSelector(ctx.main, '[data-testid="product-space-stop-and-switch"]', 10_000)
        confirmed = true
      }
      // 目标空间加载失败（如空间正在 closing）：报 TARGET_SPACE_LOAD_FAILED，调用方按环境受阻记 not_run。
      const retryVisible = await evaluate<boolean>(ctx.main, visibleExpression('[data-testid="product-space-retry-target-load"], [data-testid="product-space-retry-failed"]')).catch(() => false)
      if (retryVisible) {
        const dialogText = await evaluate<string>(ctx.main, `((document.querySelector(${JSON.stringify(SWITCH_DIALOG)})||{}).textContent||'').slice(0,200)`).catch(() => '')
        throw new LiveAdminError('TARGET_SPACE_LOAD_FAILED', `目标空间加载失败，切换止步（当前=${await currentSpaceName(ctx.main).catch(() => '?')}）：${dialogText}`, 1)
      }
      const dialogGone = await waitForVisibleGone(ctx.main, SWITCH_DIALOG, 2_000).catch(() => false)
      const now = await currentSpaceName(ctx.main).catch(() => null)
      if (dialogGone && now === targetName) break
      if (Date.now() >= deadline) {
        throw new LiveAdminError('SPACE_SWITCH_TIMEOUT', `空间切换没完成（当前=${now ?? '?'} 目标=${targetName}${confirmed ? '，已代点停止并切换' : ''}）`, 1)
      }
      await sleep(800)
    }
  } else {
    // 已在目标空间（disabled 项，焦点跳不过去）：只收菜单。
    await pressEscape(ctx.main)
    await pressEscape(ctx.main)
  }
  await sleep(1_000)
  if (before !== targetName) {
    // 切换后设置页签若还挂着（上一空间语境），先收掉防读到旧语境。
    await evaluate(ctx.main, `(() => {
      const tab = document.querySelector('[data-testid="topbar-tab"][data-tab-type="settings"]')
      if (!tab) return false
      const btn = tab.querySelector('button')
      if (!btn) return false
      btn.click()
      return true
    })()`).catch(() => undefined)
    await sleep(600)
  }
  return targetName
}

/** 环境受阻面（计费/限流/服务不可用）：回复里有这些字样时不判产品失败，记 not_run。 */
const ENV_BLOCKED_REPLY_PATTERN = /计费错误|余额不足|限流|rate.?limit|Service Error|暂时无法|稍后再试/i

// ------------------------------------------------------------------ NM-01

async function scenarioNm01(ctx: RunContext): Promise<void> {
  const personalLabel = requireKey(ctx.bundle, 'settings.profile.personalNameLabel')
  const personalHint = requireKey(ctx.bundle, 'settings.profile.personalNameHint')
  const renameTo = ctx.renameTo ?? 'IDNT625测甲'

  let personalBaseline: NameBaseline | null = null
  let personalSpaceName: string | null = null

  await runStep(ctx, 'ensure-personal-context', async (stepDir) => {
    const items = await readSpaceItems(ctx)
    const personal = items.find((item) => item.kind === 'personal')
    if (!personal) return { verdict: 'failed', code: 'PERSONAL_SPACE_ITEM_MISSING', items }
    personalSpaceName = personal.name
    if (!personal.active) {
      await switchToSpace(ctx, { kind: 'personal' })
    }
    const now = await currentSpaceName(ctx.main)
    await shot(ctx, 'ensure-personal-context', 'home')
    return {
      verdict: now === personal.name ? 'passed' : 'failed',
      code: now === personal.name ? undefined : 'SPACE_NOT_PERSONAL',
      items,
      current_space: now,
      personal_space_name: personal.name,
    }
  })

  await runStep(ctx, 'open-settings-via-menu', async () => {
    await openSettingsViaMenu(ctx)
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'open-settings-via-menu', 'landed-profile')
    return {
      verdict: facts.input_count === 1 ? 'passed' : 'failed',
      code: facts.input_count === 1 ? undefined : 'NAME_INPUT_COUNT_NOT_1',
      input_count: facts.input_count,
    }
  })

  await runStep(ctx, 'name-field-form', async () => {
    const stable = await readStableActiveNameInput(ctx)
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'name-field-form', 'form')
    const labelOk = facts.label === personalLabel
    const hintOk = facts.hint === personalHint
    const formOk = labelOk && hintOk && facts.present && facts.input_count === 1
    // 基线有效性（审查 P1-1）：form 判定面全对且稳定读数非空串，才作为还原依据。
    personalBaseline = formOk && stable !== '' ? { value: stable, label: facts.label } : null
    return {
      verdict: formOk ? 'passed' : 'failed',
      code: !facts.present ? 'NAME_INPUT_MISSING'
        : !labelOk ? 'LABEL_MISMATCH'
          : !hintOk ? 'HINT_MISMATCH' : undefined,
      facts,
      label_expected: personalLabel,
      hint_expected: personalHint,
      baseline: personalBaseline,
      baseline_valid: personalBaseline !== null,
    }
  })

  await runStep(ctx, 'rename-personal', async () => {
    // 写值前置（审查 P1-1）：基线在场且语境 label 与捕获时一致，否则不写。
    const pre = await renamePreconditions(ctx, personalBaseline, 'rename-personal')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts, rename_to: renameTo }
    }
    await setActiveNameThroughUi(ctx, renameTo)
    // 保存成功 → 登记信号兜底待还原项（审查 P1-2）。
    pendingNameRestore = { ctx, baseline: pre.baseline }
    const after = await readNameFacts(ctx)
    await shot(ctx, 'rename-personal', 'renamed')
    return {
      verdict: after.value === renameTo ? 'passed' : 'failed',
      code: after.value === renameTo ? undefined : 'RENAME_NOT_REFLECTED',
      value_after: after.value,
      error_after: after.error,
    }
  })

  await runStep(ctx, 'home-greeting-follows', async () => {
    await goHome(ctx.main)
    await sleep(1_000)
    const greeting = await evaluate<string | null>(ctx.main, `(() => {
      const el = document.querySelector(${JSON.stringify(HOME_TITLE)})
      return el ? ((el.textContent) || '').trim() : null
    })()`)
    await shot(ctx, 'home-greeting-follows', 'greeting')
    const hit = greeting !== null && greeting.includes(renameTo)
    return {
      verdict: hit ? 'passed' : 'failed',
      code: hit ? undefined : 'GREETING_NOT_UPDATED',
      greeting_observed: greeting,
      needle: renameTo,
    }
  })

  if (!ctx.projectId) {
    await runStep(ctx, 'real-turn-appellation', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id（个人空间项目），真实会话步不跑',
    }))
  } else {
    await runStep(ctx, 'real-turn-appellation', async () => {
      await enterProjectWithCatalog(ctx, ctx.projectId ?? '')
      await startNewSession(ctx.main, 30_000)
      const message = askNameMessage(ctx.bundle.language)
      const before = await readThread(ctx.main)
      await typeComposer(ctx.main, message)
      await shot(ctx, 'real-turn-appellation', 'typed')
      await sendMessage(ctx.main)
      const turn = await waitTurnEnd(ctx.main, { timeoutMs: ctx.turnTimeoutMs })
      const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
      const sessionId = await currentSessionId(ctx.main)
      await shot(ctx, 'real-turn-appellation', 'turn-end')
      const reading = await readThread(ctx.main)
      const lastText = reading.lastTurnText ?? ''
      if (turn.timedOut) {
        return { verdict: 'not_run', code: 'TURN_TIMEOUT', session_id: sessionId, note: '环境受阻（超时），记 not_run；只发一次不重试' }
      }
      if (failed) {
        return { verdict: 'not_run', code: 'TURN_FAILED', session_id: sessionId, reply_tail: lastText.slice(-200), note: '本轮无新增产出且有错误横幅/限流 → 环境受阻，记 not_run' }
      }
      if (reading.chat_pane_ok === false) {
        return { verdict: 'not_run', code: 'CHAT_PANE_READ_FAILED', session_id: sessionId }
      }
      if (lastText.trim().length === 0) {
        return { verdict: 'not_run', code: 'REAL_REPLY_UNVERIFIED', reply_tail: lastText.slice(-200), note: '没有确认到真实助手回答——通过闸只认非空正文' }
      }
      if (ENV_BLOCKED_REPLY_PATTERN.test(lastText)) {
        return { verdict: 'not_run', code: 'ENV_BLOCKED_REPLY', reply_tail: lastText.slice(-200), note: '回复是计费/限流/服务受阻文案 → 环境受阻记 not_run（补额度后复跑），不判产品失败' }
      }
      const hit = lastText.includes(renameTo)
      return {
        verdict: hit ? 'passed' : 'failed',
        code: hit ? undefined : 'APPELLATION_NOT_IN_REPLY',
        reply_tail: lastText.slice(-300),
        needle: renameTo,
        session_id: sessionId,
      }
    })
  }

  await runStep(ctx, 'restore-name', async () => {
    await openSettingsPage(ctx, 'profile')
    if (!personalBaseline) {
      // 基线无效 ⇒ 改名前置已拦下、姓名未动：还原步按 not_run 记录（restore_pending=false，
      // 不触发退出码 3——数据确实没动过）。
      return { verdict: 'not_run', code: 'BASELINE_MISSING', restore_pending: false, note: '无有效基线——改名前置已拦下、姓名未动过，还原步不执行' }
    }
    const pre = await renamePreconditions(ctx, personalBaseline, 'restore-name')
    if (!pre.ok) {
      ctx.restoreIssues.push(`restore-name ${pre.code}`)
      return { verdict: 'failed', code: pre.code, note: pre.note, facts: pre.facts, restore_pending: true }
    }
    try {
      await setActiveNameThroughUi(ctx, personalBaseline.value)
    } catch (error) {
      ctx.restoreIssues.push('restore-name 保存还原值抛错')
      throw error
    }
    pendingNameRestore = null
    const after = await readNameFacts(ctx)
    await shot(ctx, 'restore-name', 'restored')
    const ok = after.value === personalBaseline.value
    if (!ok) ctx.restoreIssues.push('restore-name RESTORE_MISMATCH')
    return {
      verdict: ok ? 'passed' : 'failed',
      code: ok ? undefined : 'RESTORE_MISMATCH',
      restored_to: after.value,
      baseline: personalBaseline.value,
      restore_pending: !ok,
    }
  })

  await runStep(ctx, 'home-greeting-restored', async () => {
    if (!personalBaseline) {
      return { verdict: 'not_run', code: 'BASELINE_MISSING', restore_pending: false, note: '无有效基线（改名未发生），问候语还原面没有对照值，不判' }
    }
    await goHome(ctx.main)
    await sleep(1_000)
    const greeting = await evaluate<string | null>(ctx.main, `(() => {
      const el = document.querySelector(${JSON.stringify(HOME_TITLE)})
      return el ? ((el.textContent) || '').trim() : null
    })()`)
    await shot(ctx, 'home-greeting-restored', 'greeting')
    const back = greeting !== null && greeting.includes(personalBaseline.value)
      && (renameTo === personalBaseline.value || !greeting.includes(renameTo))
    return {
      verdict: back ? 'passed' : 'failed',
      code: back ? undefined : 'GREETING_NOT_RESTORED',
      greeting_observed: greeting,
      baseline: personalBaseline.value,
    }
  })
}

/** 进入项目（首页卡不在 DOM 时先走「全部项目」目录兜底，同 USET-04 编排）。 */
async function enterProjectWithCatalog(ctx: RunContext, projectId: string): Promise<void> {
  await goHome(ctx.main)
  const cardSelector = `[data-testid="home-project-card"][data-product-space-id="${projectId}"]`
  const cardOnHome = await evaluate<boolean>(ctx.main, `Boolean(document.querySelector(${JSON.stringify(cardSelector)}))`).catch(() => false)
  if (!cardOnHome) {
    await clickSelector(ctx.main, '[data-testid="home-project-all-link"]', 15_000)
    await waitForVisible(ctx.main, cardSelector, 30_000)
  }
  await enterProject(ctx.main, projectId, 60_000)
}

// ------------------------------------------------------------------ NM-02

async function scenarioNm02(ctx: RunContext): Promise<void> {
  if (!ctx.spaceName) throw new LiveAdminError('USAGE_ERROR', 'nm02 需要 --space-name（企业空间名）', 2)
  const enterpriseLabelTemplate = requireKey(ctx.bundle, 'settings.profile.enterpriseNameLabel')
  const enterpriseHint = requireKey(ctx.bundle, 'settings.profile.spaceNameDesc')
  const personalLabel = requireKey(ctx.bundle, 'settings.profile.personalNameLabel')
  const renameTo = ctx.renameTo ?? 'IDNT625测乙'
  const spaceName = ctx.spaceName

  let enterpriseBaseline: NameBaseline | null = null
  let personalBaseline: NameBaseline | null = null
  let initialSpace: string | null = null

  await runStep(ctx, 'capture-personal-baseline', async () => {
    initialSpace = await currentSpaceName(ctx.main)
    // 先切到个人空间读个人姓名基线（改名隔离对照用），再切回企业空间。
    await switchToSpace(ctx, { kind: 'personal' })
    await openSettingsPage(ctx, 'profile')
    // 基线有效性（审查 P1-1）：label 必须是个人语境期望值且值非空串，否则不落档。
    personalBaseline = await captureNameBaseline(ctx, personalLabel)
    const personalFacts = await readNameFacts(ctx)
    await shot(ctx, 'capture-personal-baseline', 'personal-form')
    if (personalFacts.label !== personalLabel) {
      return { verdict: 'failed', code: 'PERSONAL_LABEL_IN_PERSONAL_CTX', facts: personalFacts, expected_label: personalLabel }
    }
    await switchToSpace(ctx, { kind: 'enterprise', name: spaceName })
    const now = await currentSpaceName(ctx.main)
    return {
      verdict: now === spaceName ? 'passed' : 'failed',
      code: now === spaceName ? undefined : 'BACK_TO_ENTERPRISE_FAILED',
      personal_baseline: personalBaseline,
      baseline_valid: personalBaseline !== null,
      initial_space: initialSpace,
      current_space: now,
    }
  })

  await runStep(ctx, 'name-field-form', async () => {
    await openSettingsPage(ctx, 'profile')
    const expectedLabel = interpolate(enterpriseLabelTemplate, { name: spaceName })
    const stable = await readStableActiveNameInput(ctx)
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'name-field-form', 'enterprise-form')
    const labelOk = facts.label === expectedLabel
    const hintOk = facts.hint === enterpriseHint
    // 级联防护（审查 P1-1）：上一轮切回企业失败时页面还在个人语境——label 不符
    // 就不得把个人姓名读成企业基线；只有 label 相符且稳定读数非空串才落档。
    enterpriseBaseline = labelOk && hintOk && facts.present && facts.input_count === 1 && stable !== ''
      ? { value: stable, label: facts.label }
      : null
    return {
      verdict: labelOk && hintOk && facts.present && facts.input_count === 1 ? 'passed' : 'failed',
      code: !facts.present ? 'NAME_INPUT_MISSING'
        : !labelOk ? 'LABEL_MISMATCH'
          : !hintOk ? 'HINT_MISMATCH' : undefined,
      facts,
      label_expected: expectedLabel,
      hint_expected: enterpriseHint,
      baseline: enterpriseBaseline,
      baseline_valid: enterpriseBaseline !== null,
    }
  })

  await runStep(ctx, 'rename-enterprise', async () => {
    // 写值前置（审查 P1-1）：基线在场且语境 label 与捕获时一致，否则不写。
    const pre = await renamePreconditions(ctx, enterpriseBaseline, 'rename-enterprise')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts, rename_to: renameTo }
    }
    await setActiveNameThroughUi(ctx, renameTo)
    // 保存成功 → 登记信号兜底待还原项（审查 P1-2）。
    pendingNameRestore = { ctx, baseline: pre.baseline }
    const after = await readNameFacts(ctx)
    await shot(ctx, 'rename-enterprise', 'renamed')
    return {
      verdict: after.value === renameTo ? 'passed' : 'failed',
      code: after.value === renameTo ? undefined : 'RENAME_NOT_REFLECTED',
      value_after: after.value,
      error_after: after.error,
    }
  })

  if (!ctx.projectId) {
    await runStep(ctx, 'roster-shows-new-name', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id（企业空间项目），名册步不跑',
    }))
    await runStep(ctx, 'real-turn-appellation', async () => ({
      verdict: 'not_run', code: 'PROJECT_ID_MISSING', note: '未提供 --project-id，真实会话步不跑',
    }))
  } else {
    await runStep(ctx, 'roster-shows-new-name', async () => {
      await enterProjectWithCatalog(ctx, ctx.projectId ?? '')
      const entrySeen = await waitForVisible(ctx.main, '[data-testid="pc-members-button"]', 20_000)
      if (!entrySeen) {
        await shot(ctx, 'roster-shows-new-name', 'entry-missing')
        return { verdict: 'failed', code: 'MEMBERS_ENTRY_MISSING' }
      }
      await clickSelector(ctx.main, '[data-testid="pc-members-button"]', 15_000)
      const rosterSeen = await waitForVisible(ctx.main, '[data-testid="project-members-roster"]', 20_000)
      if (!rosterSeen) {
        await shot(ctx, 'roster-shows-new-name', 'roster-missing')
        return { verdict: 'failed', code: 'ROSTER_MISSING' }
      }
      await sleep(800)
      const selfRow = await evaluate<{ name: string | null; has_avatar_img: boolean } | null>(ctx.main, `(() => {
        const rows = document.querySelectorAll('[data-testid="project-members-roster-row"]')
        for (const row of rows) {
          if (!row.querySelector('[data-testid="project-members-roster-me"]')) continue
          // 名字是 flex-1 的 span；行里第一个 span 是头像首字母块（AvatarGlyph），不能拿。
          const span = row.querySelector('span.flex-1') || row.querySelector('span')
          const img = row.querySelector('img')
          return { name: span ? ((span.textContent) || '').trim() : null, has_avatar_img: Boolean(img) }
        }
        return null
      })()`)
      const rosterNames = await evaluate<string[]>(ctx.main, `(() => {
        return Array.from(document.querySelectorAll('[data-testid="project-members-roster-row"]')).map((row) => {
          const span = row.querySelector('span.flex-1') || row.querySelector('span')
          return span ? ((span.textContent) || '').trim() : ''
        })
      })()`)
      await shot(ctx, 'roster-shows-new-name', 'roster')
      await clickSelector(ctx.main, '[data-testid="project-members-close"]', 10_000).catch(() => undefined)
      await sleep(600)
      if (!selfRow) {
        return { verdict: 'failed', code: 'SELF_ROW_MISSING', roster_names: rosterNames }
      }
      const hit = selfRow.name === renameTo
      return {
        verdict: hit ? 'passed' : 'failed',
        code: hit ? undefined : 'SELF_ROW_NOT_NEW_NAME',
        self_row: selfRow,
        roster_names: rosterNames,
        needle: renameTo,
      }
    })

    await runStep(ctx, 'real-turn-appellation', async () => {
      await startNewSession(ctx.main, 30_000)
      const message = askNameMessage(ctx.bundle.language)
      const before = await readThread(ctx.main)
      await typeComposer(ctx.main, message)
      await shot(ctx, 'real-turn-appellation', 'typed')
      await sendMessage(ctx.main)
      const turn = await waitTurnEnd(ctx.main, { timeoutMs: ctx.turnTimeoutMs })
      const failed = turnFailed(turn.reading, { sawRunning: turn.sawRunning, before })
      const sessionId = await currentSessionId(ctx.main)
      await shot(ctx, 'real-turn-appellation', 'turn-end')
      const reading = await readThread(ctx.main)
      const lastText = reading.lastTurnText ?? ''
      if (turn.timedOut) {
        return { verdict: 'not_run', code: 'TURN_TIMEOUT', session_id: sessionId, note: '环境受阻（超时），记 not_run；只发一次不重试' }
      }
      if (failed) {
        return { verdict: 'not_run', code: 'TURN_FAILED', session_id: sessionId, reply_tail: lastText.slice(-200), note: '本轮无新增产出且有错误横幅/限流 → 环境受阻，记 not_run' }
      }
      if (reading.chat_pane_ok === false) {
        return { verdict: 'not_run', code: 'CHAT_PANE_READ_FAILED', session_id: sessionId }
      }
      if (lastText.trim().length === 0) {
        return { verdict: 'not_run', code: 'REAL_REPLY_UNVERIFIED', reply_tail: lastText.slice(-200), note: '没有确认到真实助手回答' }
      }
      if (ENV_BLOCKED_REPLY_PATTERN.test(lastText)) {
        return { verdict: 'not_run', code: 'ENV_BLOCKED_REPLY', reply_tail: lastText.slice(-200), note: '回复是计费/限流/服务受阻文案 → 环境受阻记 not_run（补额度后复跑），不判产品失败' }
      }
      const hit = lastText.includes(renameTo)
      return {
        verdict: hit ? 'passed' : 'failed',
        code: hit ? undefined : 'APPELLATION_NOT_IN_REPLY',
        reply_tail: lastText.slice(-300),
        needle: renameTo,
        session_id: sessionId,
      }
    })
  }

  await runStep(ctx, 'personal-name-unchanged', async () => {
    await switchToSpace(ctx, { kind: 'personal' })
    await openSettingsPage(ctx, 'profile')
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'personal-name-unchanged', 'personal-form')
    const labelOk = facts.label === personalLabel
    const valueOk = personalBaseline !== null && facts.value === personalBaseline.value
    return {
      verdict: labelOk && valueOk ? 'passed' : 'failed',
      code: !labelOk ? 'LABEL_MISMATCH' : !valueOk ? 'PERSONAL_NAME_CHANGED' : undefined,
      facts,
      label_expected: personalLabel,
      personal_baseline: personalBaseline,
    }
  })

  await runStep(ctx, 'restore-enterprise-name', async () => {
    await switchToSpace(ctx, { kind: 'enterprise', name: spaceName })
    await openSettingsPage(ctx, 'profile')
    if (!enterpriseBaseline) {
      // 基线无效 ⇒ 改名前置已拦下、企业姓名未动：not_run 且数据没动过（restore_pending=false）。
      return { verdict: 'not_run', code: 'BASELINE_MISSING', restore_pending: false, note: '无有效企业姓名基线——改名前置已拦下、姓名未动过，还原步不执行' }
    }
    const pre = await renamePreconditions(ctx, enterpriseBaseline, 'restore-enterprise-name')
    if (!pre.ok) {
      ctx.restoreIssues.push(`restore-enterprise-name ${pre.code}`)
      return { verdict: 'failed', code: pre.code, note: pre.note, facts: pre.facts, restore_pending: true }
    }
    try {
      await setActiveNameThroughUi(ctx, enterpriseBaseline.value)
    } catch (error) {
      ctx.restoreIssues.push('restore-enterprise-name 保存还原值抛错')
      throw error
    }
    pendingNameRestore = null
    const after = await readNameFacts(ctx)
    await shot(ctx, 'restore-enterprise-name', 'restored')
    const ok = after.value === enterpriseBaseline.value
    if (!ok) ctx.restoreIssues.push('restore-enterprise-name RESTORE_MISMATCH')
    return {
      verdict: ok ? 'passed' : 'failed',
      code: ok ? undefined : 'RESTORE_MISMATCH',
      restored_to: after.value,
      baseline: enterpriseBaseline.value,
      restore_pending: !ok,
    }
  })

  await runStep(ctx, 'restore-initial-space', async () => {
    if (!initialSpace) {
      ctx.restoreIssues.push('restore-initial-space INITIAL_SPACE_UNKNOWN')
      return { verdict: 'not_run', code: 'INITIAL_SPACE_UNKNOWN', restore_pending: true, note: '进入时空间名没读到——本场景切换过空间，空间位置还原未确认' }
    }
    const items = await readSpaceItems(ctx)
    const target = items.find((item) => item.name === initialSpace)
    if (!target) {
      ctx.restoreIssues.push('restore-initial-space INITIAL_SPACE_ITEM_MISSING')
      return { verdict: 'not_run', code: 'INITIAL_SPACE_ITEM_MISSING', items, restore_pending: true }
    }
    if (!target.active) await switchToSpace(ctx, { kind: target.kind === 'enterprise' ? 'enterprise' : 'personal', name: target.name })
    const now = await currentSpaceName(ctx.main)
    const ok = now === initialSpace
    if (!ok) ctx.restoreIssues.push('restore-initial-space RESTORE_SPACE_MISMATCH')
    return {
      verdict: ok ? 'passed' : 'failed',
      code: ok ? undefined : 'RESTORE_SPACE_MISMATCH',
      restored_space: now,
      restore_pending: !ok,
    }
  })
}

// ------------------------------------------------------------------ NM-03

async function scenarioNm03(ctx: RunContext): Promise<void> {
  const personalLabel = requireKey(ctx.bundle, 'settings.profile.personalNameLabel')
  const enterpriseLabelTemplate = requireKey(ctx.bundle, 'settings.profile.enterpriseNameLabel')
  const spaceName = ctx.spaceName
  if (!spaceName) throw new LiveAdminError('USAGE_ERROR', 'nm03 需要 --space-name（企业空间名）', 2)
  const spaceName2 = ctx.spaceName2

  interface Visit {
    key: string
    kind: 'personal' | 'enterprise'
    name: string | null
    label: string
    hint: string
    value: string | null
    facts: NameFieldFacts
    screenshot: string | null
  }
  const visits: Visit[] = []
  let initialSpace: string | null = null

  await runStep(ctx, 'record-initial-space', async () => {
    initialSpace = await currentSpaceName(ctx.main)
    return { verdict: initialSpace ? 'passed' : 'failed', code: initialSpace ? undefined : 'CURRENT_LABEL_MISSING', current: initialSpace }
  })

  const visitContext = async (key: string, target: { kind: 'personal' | 'enterprise'; name?: string }): Promise<Visit> => {
    const name = await switchToSpace(ctx, target)
    await openSettingsPage(ctx, 'profile')
    const stable = await readStableActiveNameInput(ctx)
    const facts = await readNameFacts(ctx)
    const expectedLabel = target.kind === 'personal'
      ? personalLabel
      : interpolate(enterpriseLabelTemplate, { name: name })
    const shotFile = await shot(ctx, `visit-${key}`, 'form')
    return { key, kind: target.kind, name, label: facts.label, hint: facts.hint, value: stable, facts, screenshot: shotFile }
  }

  const judgeVisit = (visit: Visit): { verdict: Verdict; code?: string } => {
    const expectedLabel = visit.kind === 'personal'
      ? personalLabel
      : interpolate(enterpriseLabelTemplate, { name: visit.name ?? '' })
    const labelOk = visit.facts.label === expectedLabel
    const hintOk = visit.facts.hint === (visit.kind === 'personal'
      ? requireKey(ctx.bundle, 'settings.profile.personalNameHint')
      : requireKey(ctx.bundle, 'settings.profile.spaceNameDesc'))
    return {
      verdict: labelOk && hintOk && visit.facts.input_count === 1 ? 'passed' : 'failed',
      code: !labelOk ? 'LABEL_MISMATCH' : !hintOk ? 'HINT_MISMATCH' : visit.facts.input_count !== 1 ? 'NAME_INPUT_COUNT_NOT_1' : undefined,
    }
  }

  await runStep(ctx, 'visit-personal', async () => {
    const visit = await visitContext('personal', { kind: 'personal' })
    visits.push(visit)
    const judge = judgeVisit(visit)
    return { ...judge, visit }
  })

  await runStep(ctx, 'visit-enterprise-1', async () => {
    const visit = await visitContext('enterprise-1', { kind: 'enterprise', name: spaceName })
    visits.push(visit)
    const judge = judgeVisit(visit)
    return { ...judge, visit }
  })

  if (spaceName2) {
    await runStep(ctx, 'visit-enterprise-2', async () => {
      let visit: Visit
      try {
        visit = await visitContext('enterprise-2', { kind: 'enterprise', name: spaceName2 })
      } catch (error) {
        if (error instanceof LiveAdminError && error.code === 'TARGET_SPACE_LOAD_FAILED') {
          return { verdict: 'not_run' as const, code: 'TARGET_SPACE_LOAD_FAILED', message: error.message, note: '目标空间加载失败（staging 上该企业空间处于 closing 态），enterprise-2 语境不可达，按环境受阻记 not_run' }
        }
        throw error
      }
      visits.push(visit)
      const judge = judgeVisit(visit)
      // 隔离：第二个空间的值不得等于第一个空间的值（除非两空间本就同名值——如实记录）。
      const ent1 = visits.find((v) => v.key === 'enterprise-1')
      const crossLeak = ent1 !== undefined && ent1.value !== null && visit.value === ent1.value && visit.name !== ent1.name
      return { ...judge, visit, cross_space_same_value: crossLeak }
    })
    await runStep(ctx, 'revisit-personal-no-residue', async () => {
      const first = visits.find((v) => v.key === 'personal')
      const revisit = await visitContext('personal-revisit', { kind: 'personal' })
      visits.push(revisit)
      const judge = judgeVisit(revisit)
      const valueOk = first !== undefined && revisit.value === first.value
      return {
        ...judge,
        verdict: judge.verdict === 'passed' && valueOk ? 'passed' : 'failed',
        code: !valueOk ? 'VALUE_RESIDUE' : judge.code,
        first_visit_value: first?.value ?? null,
        revisit_value: revisit.value,
      }
    })
  }

  await runStep(ctx, 'restore-initial-space', async () => {
    if (!initialSpace) {
      ctx.restoreIssues.push('restore-initial-space INITIAL_SPACE_UNKNOWN')
      return { verdict: 'not_run', code: 'INITIAL_SPACE_UNKNOWN', restore_pending: true, note: '进入时空间名没读到——本场景切换过空间，空间位置还原未确认' }
    }
    const items = await readSpaceItems(ctx)
    const target = items.find((item) => item.name === initialSpace)
    if (!target) {
      ctx.restoreIssues.push('restore-initial-space INITIAL_SPACE_ITEM_MISSING')
      return { verdict: 'not_run', code: 'INITIAL_SPACE_ITEM_MISSING', items, restore_pending: true }
    }
    if (!target.active) await switchToSpace(ctx, { kind: target.kind === 'enterprise' ? 'enterprise' : 'personal', name: target.name })
    const now = await currentSpaceName(ctx.main)
    const ok = now === initialSpace
    if (!ok) ctx.restoreIssues.push('restore-initial-space RESTORE_SPACE_MISMATCH')
    return {
      verdict: ok ? 'passed' : 'failed',
      code: ok ? undefined : 'RESTORE_SPACE_MISMATCH',
      restored_space: now,
      restore_pending: !ok,
      visits: visits.map((visit) => ({ key: visit.key, kind: visit.kind, name: visit.name, label: visit.label, hint: visit.hint, value: visit.value })),
    }
  })
}

// ------------------------------------------------------------------ NM-04

async function scenarioNm04(ctx: RunContext): Promise<void> {
  const personalLabel = requireKey(ctx.bundle, 'settings.profile.personalNameLabel')
  const personalHint = requireKey(ctx.bundle, 'settings.profile.personalNameHint')

  await runStep(ctx, 'space-inventory-single-personal', async () => {
    const items = await readSpaceItems(ctx)
    await shot(ctx, 'space-inventory-single-personal', 'menu')
    const personalOnly = items.length === 1 && items[0]?.kind === 'personal'
    return {
      verdict: personalOnly ? 'passed' : 'failed',
      code: personalOnly ? undefined : 'SPACE_INVENTORY_NOT_PERSONAL_ONLY',
      items,
    }
  })

  await runStep(ctx, 'open-settings-via-menu', async () => {
    await openSettingsViaMenu(ctx)
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'open-settings-via-menu', 'landed-profile')
    return {
      verdict: facts.input_count === 1 ? 'passed' : 'failed',
      code: facts.input_count === 1 ? undefined : 'NAME_INPUT_COUNT_NOT_1',
      input_count: facts.input_count,
    }
  })

  await runStep(ctx, 'personal-form-and-no-empty-card', async () => {
    const facts = await readNameFacts(ctx)
    const labelOk = facts.label === personalLabel
    const hintOk = facts.hint === personalHint
    // 主断言（审查 P2）：退役整块（列表+空态卡）的 testid 家族 profile-space-name-*
    // 在页面 DOM 全无；中文文案断言降级为辅助证据（locale 文案可漂移）。
    const retiredTestids = await evaluate<string[]>(ctx.main, `(() => {
      return Array.from(document.querySelectorAll('[data-testid^="profile-space-name"]')).map((el) => el.getAttribute('data-testid') || '')
    })()`)
    const emptyCardText = '你还没有加入任何企业空间'
    const retiredTextHits = await evaluate<string[]>(ctx.main, `(() => {
      const wanted = ${JSON.stringify([emptyCardText])}
      const text = document.body.textContent || ''
      return wanted.filter((t) => text.includes(t))
    })()`)
    await shot(ctx, 'personal-form-and-no-empty-card', 'form')
    const passed = labelOk && hintOk && retiredTestids.length === 0
    return {
      verdict: passed ? 'passed' : 'failed',
      code: !labelOk ? 'LABEL_MISMATCH' : !hintOk ? 'HINT_MISMATCH' : retiredTestids.length > 0 ? 'RETIRED_ROW_TESTIDS_PRESENT' : undefined,
      facts,
      label_expected: personalLabel,
      hint_expected: personalHint,
      retired_testids: retiredTestids,
      retired_text_hits_auxiliary: retiredTextHits,
      note: '主断言=退役 testid（profile-space-name-*）全无；中文文案命中只作辅助记录不入判定',
    }
  })
}

// ------------------------------------------------------------------ NM-05

/**
 * 系统文件框路径键入（osascript；Accessibility 已授权时可用）。路径经剪贴板
 * 粘贴（pbcopy + cmd+V）而不是逐字 keystroke——2026-12-30 实例 6252 全屏截图
 * 实证：中文输入法激活时逐字 keystroke 会被输入法组合改写（"/tmp/..." 首字符
 * 变 "\"），粘贴绕过输入法，稳定落进「前往文件夹」浮层。
 */
async function typePathInOpenPanel(pid: number, path: string): Promise<{ ok: boolean; stderr: string }> {
  const copy = spawnSync('pbcopy', { input: path, encoding: 'utf8', timeout: 5_000 })
  if (copy.status !== 0) {
    return { ok: false, stderr: `pbcopy failed: ${((copy.stderr ?? '') as string).slice(0, 200)}` }
  }
  const script = [
    'tell application "System Events"',
    `  set frontmost of (first process whose unix id is ${pid}) to true`,
    '  delay 0.6',
    '  keystroke "g" using {command down, shift down}',
    '  delay 0.9',
    '  keystroke "v" using {command down}',
    '  delay 0.7',
    '  key code 36',
    '  delay 1.3',
    '  key code 36',
    'end tell',
  ].join('\n')
  return new Promise((resolvePromise) => {
    const child = spawn('osascript', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('close', (code) => resolvePromise({ ok: code === 0, stderr: stderr.slice(0, 300) }))
  })
}

/** 读实例调试端口对应的 Electron 主进程 PID（lsof LISTEN 归属）。 */
function electronPidForPort(port: number): number | null {
  try {
    const out = execSync(`lsof -tiTCP:${port} -sTCP:LISTEN`, { encoding: 'utf8' }) as string
    const pid = Number.parseInt(out.trim().split('\n')[0] ?? '', 10)
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

async function scenarioNm05(ctx: RunContext): Promise<void> {
  const avatarGlobalNote = requireKey(ctx.bundle, 'settings.profile.avatarGlobalNote')

  await runStep(ctx, 'account-card-facts', async () => {
    await openSettingsViaMenu(ctx)
    const cardVisible = await waitForVisible(ctx.main, `${SURFACE} [data-testid="profile-account-card"]`, 20_000)
    if (!cardVisible) return { verdict: 'failed', code: 'ACCOUNT_CARD_MISSING' }
    const reading = await evaluate<{
      has_avatar_trigger: boolean
      has_meta: boolean
      has_number: boolean
      global_note: string
      inputs_in_card: number
      name_input_in_card: boolean
      reset_visible: boolean
    }>(ctx.main, `(() => {
      const card = document.querySelector(${JSON.stringify(`${SURFACE} [data-testid="profile-account-card"]`)})
      if (!card) return { has_avatar_trigger: false, has_meta: false, has_number: false, global_note: '', inputs_in_card: -1, name_input_in_card: false, reset_visible: false }
      const note = card.querySelector('[data-testid="profile-avatar-global-note"]')
      const reset = card.querySelector('[data-testid="profile-avatar-reset"]')
      const r = reset ? reset.getBoundingClientRect() : null
      return {
        has_avatar_trigger: Boolean(card.querySelector('[data-testid="profile-avatar-trigger"]')),
        has_meta: Boolean(card.querySelector('[data-testid="profile-account-meta"]')),
        has_number: Boolean(card.querySelector('[data-testid="profile-account-number"]')),
        global_note: note ? ((note.textContent) || '').trim() : '',
        inputs_in_card: card.querySelectorAll('input, textarea').length,
        name_input_in_card: Boolean(card.querySelector('[data-testid="profile-name-input"]')),
        reset_visible: Boolean(reset && r && r.width > 0 && r.height > 0),
      }
    })()`)
    await shot(ctx, 'account-card-facts', 'card')
    const noteOk = reading.global_note === avatarGlobalNote
    const passed = reading.has_avatar_trigger && reading.has_meta && reading.has_number
      && noteOk && reading.inputs_in_card === 0 && !reading.name_input_in_card
    return {
      verdict: passed ? 'passed' : 'failed',
      code: !reading.has_avatar_trigger ? 'AVATAR_TRIGGER_MISSING'
        : !reading.has_meta ? 'META_MISSING'
          : !reading.has_number ? 'NUMBER_MISSING'
            : !noteOk ? 'GLOBAL_NOTE_MISMATCH'
              : reading.inputs_in_card !== 0 ? 'CARD_HAS_INPUTS' : 'NAME_INPUT_IN_CARD',
      reading,
      global_note_expected: avatarGlobalNote,
    }
  })

  // P0 门控（审查修复）：只有本次运行确认到的上传成功（上传后「恢复默认」钮
  // 出现）才允许点「恢复默认」——否则不碰头像，防把既有头像误清。
  let uploadedThisRun = false

  await runStep(ctx, 'avatar-upload-via-dialog', async (stepDir) => {
    const triggerSelector = `${SURFACE} [data-testid="profile-avatar-trigger"]`
    const resetSelector = `${SURFACE} [data-testid="profile-avatar-reset"]`
    // P1-4：先读「恢复默认」可见性决定点不点触发钮——已有自定义头像就根本不开文件框。
    const beforeReset = await evaluate<boolean>(ctx.main, visibleExpression(resetSelector)).catch(() => false)
    if (beforeReset) {
      await shot(ctx, 'avatar-upload-via-dialog', 'already-custom')
      return { verdict: 'not_run', code: 'AVATAR_ALREADY_CUSTOM', note: '账号已有自定义头像——本步不点触发钮、系统文件框不打开，头像保持现状（后续步只做观察）' }
    }
    // 1x1 红色 PNG（头像由服务端裁剪，最小合法图即可）。夹具必须落在实例的
    // 隔离 HOME 里（launch.ts 设 HOME=<instanceDir>/home，主进程文件读安全门
    // 只放行该 home 与其 tmp）——2026-12-30 实例 6252 实证：/tmp 下的夹具能被
    // 文件框选中但 readFileBinary 拒读（Access denied），「恢复默认」钮永远
    // 不出现，上传步必然 UPLOAD_NOT_CONFIRMED。
    const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const avatarFile = join(ctx.instanceDir, 'home', 'poo625-avatar.png')
    writeFileSync(avatarFile, Buffer.from(PNG_BASE64, 'base64'))
    const debugPort = ctx.summary.debug_port as number | undefined
    const pid = debugPort ? electronPidForPort(debugPort) : null
    if (!pid) {
      // 本出口发生在点击触发钮之前：文件框未打开，无需收框。
      return { verdict: 'not_run', code: 'PID_UNKNOWN', note: '取不到实例主进程 PID，系统文件框无法驱动（osascript 需要前置到正确进程）；文件框未打开' }
    }
    await scrollIntoViewSelector(ctx, triggerSelector)
    await clickSelector(ctx.main, triggerSelector, 15_000)
    await sleep(1_200)
    const typed = await typePathInOpenPanel(pid, avatarFile)
    if (!typed.ok) {
      // P1-4：非成功出口用 osascript key code 53 收框（CDP Escape 够不到系统文件框）。
      const dismissed = sendEscapeToPid(pid)
      await shot(ctx, 'avatar-upload-via-dialog', 'osascript-failed')
      return { verdict: 'not_run', code: 'OSASCRIPT_FAILED', stderr: typed.stderr, dialog_dismissed: dismissed.ok, dialog_dismiss_stderr: dismissed.stderr, note: '系统文件框键入失败（Accessibility/焦点问题）；已尽力收框，头像未变' }
    }
    const resetSeen = await waitForVisible(ctx.main, resetSelector, 20_000)
    await shot(ctx, 'avatar-upload-via-dialog', 'after-upload')
    if (!resetSeen) {
      // OS 级全屏截图（CDP 截图拍不到原生文件框）：留下失败瞬间的文件框真实状态。
      const osShot = join(stepDir, 'system-dialog-at-failure.png')
      spawnSync('screencapture', ['-x', osShot], { timeout: 10_000 })
      const dismissed = sendEscapeToPid(pid)
      await shot(ctx, 'avatar-upload-via-dialog', 'reset-missing')
      return { verdict: 'not_run', code: 'UPLOAD_NOT_CONFIRMED', dialog_dismissed: dismissed.ok, dialog_dismiss_stderr: dismissed.stderr, avatar_file: avatarFile, pid, os_screenshot: existsSync(osShot) ? osShot : null, note: '上传后「恢复默认」按钮没出现（20 秒），上传是否成功不可证 → 证据缺失一律 not_run；文件框已尽力收起（两次 Escape，含「前往文件夹」浮层），防止 avatarBusy 卡死后续步骤' }
    }
    uploadedThisRun = true
    return { verdict: 'passed', avatar_file: avatarFile, pid }
  })

  await runStep(ctx, 'avatar-cross-surface', async () => {
    // 「改一处处处生效」第一面（改动=本次上传）：设置卡与顶栏账号菜单（打开态）
    // 都应出现真实头像 <img>（avatarUrl）而非首字母块。
    // P2：上传确认成功而菜单无 <img> → failed（产品回归形状）；其余出口 not_run。
    await openSettingsPage(ctx, 'profile')
    const cardReading = await evaluate<{ has_img: boolean; img_src_head: string | null } | null>(ctx.main, `(() => {
      const card = document.querySelector(${JSON.stringify(`${SURFACE} [data-testid="profile-account-card"]`)})
      if (!card) return null
      const img = Array.from(card.querySelectorAll('img')).find((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      return { has_img: Boolean(img), img_src_head: img ? ((img.getAttribute('src') || '').slice(0, 40)) : null }
    })()`)
    await shot(ctx, 'avatar-cross-surface', 'settings-card')
    await goHome(ctx.main)
    await clickSelector(ctx.main, ACCOUNT_MENU, 15_000)
    await sleep(800)
    const menuReading = await evaluate<{ img_count: number } | null>(ctx.main, `(() => {
      const scope = document.querySelector('[role="menu"]') || document.body
      const imgs = Array.from(scope.querySelectorAll('img')).filter((img) => {
        const r = img.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      return { img_count: imgs.length }
    })()`)
    await shot(ctx, 'avatar-cross-surface', 'account-menu')
    await pressEscape(ctx.main)
    if (uploadedThisRun) {
      const menuHasImg = (menuReading?.img_count ?? 0) > 0
      return {
        verdict: menuHasImg ? 'passed' : 'failed',
        code: menuHasImg ? undefined : 'MENU_AVATAR_IMG_MISSING',
        card_reading: cardReading,
        menu_reading_open: menuReading,
        note: menuHasImg
          ? '本次上传确认成功：设置卡与打开态账号菜单都出现头像 <img>'
          : '本次上传确认成功但打开态账号菜单没有头像 <img>——头像跨界面不同步，产品回归形状，判 failed',
      }
    }
    return {
      verdict: 'not_run',
      code: 'UPLOAD_NOT_CONFIRMED_THIS_RUN',
      card_reading: cardReading,
      menu_reading_open: menuReading,
      note: '本次运行没有确认到的上传成功——菜单/卡片头像读数只作观察证据，不入判定',
    }
  })

  await runStep(ctx, 'avatar-reset-restore', async () => {
    // P0：只有 uploadedThisRun 为真才允许点「恢复默认」（否则既有头像一律不碰）。
    await openSettingsPage(ctx, 'profile')
    const resetVisible = await waitForVisible(ctx.main, `${SURFACE} [data-testid="profile-avatar-reset"]`, 10_000)
    if (!uploadedThisRun) {
      return { verdict: 'not_run', code: 'UPLOAD_NOT_CONFIRMED_THIS_RUN', reset_visible_now: resetVisible, restore_pending: false, note: '本次运行没有确认到的上传成功——按 P0 纪律不点「恢复默认」，头像保持运行前现状' }
    }
    if (!resetVisible) {
      ctx.restoreIssues.push('avatar-reset-restore RESET_BUTTON_GONE（上传确认成功但此刻钮已不在）')
      return { verdict: 'failed', code: 'RESET_BUTTON_GONE', restore_pending: true, note: '上传确认成功（「恢复默认」钮出现过）但此刻已不可见——头像态不可考，恢复未确认' }
    }
    try {
      await clickSelector(ctx.main, `${SURFACE} [data-testid="profile-avatar-reset"]`, 15_000)
    } catch (error) {
      ctx.restoreIssues.push('avatar-reset-restore 点击恢复默认抛错')
      throw error
    }
    const resetGone = await waitForVisibleGone(ctx.main, `${SURFACE} [data-testid="profile-avatar-reset"]`, 20_000)
    await shot(ctx, 'avatar-reset-restore', 'after-reset')
    // 恢复后观察面（与既有证据 avatar-change-propagation-r2 同口径）：设置卡 +
    // 打开态账号菜单的头像 img 应同步消失。
    const cardAfter = await evaluate<{ has_img: boolean; img_src_head: string | null } | null>(ctx.main, `(() => {
      const card = document.querySelector(${JSON.stringify(`${SURFACE} [data-testid="profile-account-card"]`)})
      if (!card) return null
      const img = Array.from(card.querySelectorAll('img')).find((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      return { has_img: Boolean(img), img_src_head: img ? ((img.getAttribute('src') || '').slice(0, 40)) : null }
    })()`)
    await goHome(ctx.main)
    await clickSelector(ctx.main, ACCOUNT_MENU, 15_000)
    await sleep(800)
    const menuAfter = await evaluate<{ img_count: number } | null>(ctx.main, `(() => {
      const scope = document.querySelector('[role="menu"]') || document.body
      const imgs = Array.from(scope.querySelectorAll('img')).filter((img) => {
        const r = img.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })
      return { img_count: imgs.length }
    })()`)
    await shot(ctx, 'avatar-reset-restore', 'account-menu-after-reset')
    await pressEscape(ctx.main)
    const ok = resetGone
    if (!ok) ctx.restoreIssues.push('avatar-reset-restore RESET_NOT_CLEARED')
    return {
      verdict: ok ? 'passed' : 'failed',
      code: ok ? undefined : 'RESET_NOT_CLEARED',
      restore_pending: !ok,
      card_reading_after: cardAfter,
      menu_reading_open_after: menuAfter,
      note: '「恢复默认」点击后按钮消失 = avatarUrl 清空，回到默认态（本次运行上传的头像已还原）',
    }
  })

  await runStep(ctx, 'avatar-change-propagation', async () => {
    // 「改一处处处生效」判定（与既有证据 avatar-change-propagation-r2 同口径）：
    // 改动面=本次上传+恢复默认；观察面=设置卡与打开态账号菜单的头像 img
    // （菜单 img 计数必须在菜单打开时读——r2 首版误用菜单未打开时的读数已修正）。
    const cross = ctx.steps['avatar-cross-surface']
    const reset = ctx.steps['avatar-reset-restore']
    if (!cross || !reset) {
      return { verdict: 'not_run', code: 'PREREQUISITE_STEP_MISSING', note: '跨界面/恢复步没有结果记录，传播步不判' }
    }
    if (cross.verdict !== 'passed' || reset.verdict !== 'passed') {
      return { verdict: 'not_run', code: 'PREREQUISITE_NOT_PASSED', cross_verdict: cross.verdict, reset_verdict: reset.verdict, note: '前置步未双双通过（上传未确认或恢复未完成），传播链路不完整，按证据缺失记 not_run' }
    }
    const menuBefore = cross.menu_reading_open as { img_count: number } | null | undefined
    const menuAfter = reset.menu_reading_open_after as { img_count: number } | null | undefined
    const cardBefore = cross.card_reading as { has_img: boolean } | null | undefined
    const cardAfter = reset.card_reading_after as { has_img: boolean } | null | undefined
    const menuOk = (menuBefore?.img_count ?? 0) > 0 && (menuAfter?.img_count ?? 0) === 0
    const cardOk = cardBefore?.has_img === true && cardAfter?.has_img === false
    return {
      verdict: menuOk && cardOk ? 'passed' : 'failed',
      code: menuOk && cardOk ? undefined : !menuOk ? 'MENU_IMG_NOT_PROPAGATED' : 'CARD_IMG_NOT_PROPAGATED',
      menu_img_count_before_reset_open: menuBefore?.img_count ?? null,
      menu_img_count_after_reset_open: menuAfter?.img_count ?? null,
      card_has_img_before_reset: cardBefore?.has_img ?? null,
      card_has_img_after_reset: cardAfter?.has_img ?? null,
      note: '头像改动（上传/恢复默认）在设置页发生，账号菜单与设置卡两处同步生效（改一处处处生效）',
    }
  })
}

// ------------------------------------------------------------------ NM-06

async function scenarioNm06(ctx: RunContext): Promise<void> {
  const blankError = requireKey(ctx.bundle, 'settings.profile.nameErrorBlank')
  const tooLongError = requireKey(ctx.bundle, 'settings.profile.nameErrorTooLong')
  const networkError = requireKey(ctx.bundle, 'settings.profile.errorNetwork')
  const baselineHolder: { value: NameBaseline | null } = { value: null }

  await runStep(ctx, 'open-settings-baseline', async () => {
    await openSettingsViaMenu(ctx)
    // 基线有效性（审查 P1-1）：nm06 语境（个人/企业）由实例现状决定，期望 label
    // 以捕获时读数为准（非空串）；稳定读数空串不作为还原依据。
    baselineHolder.value = await captureNameBaseline(ctx, null)
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'open-settings-baseline', 'form')
    return {
      verdict: facts.present && facts.input_count === 1 ? 'passed' : 'failed',
      code: facts.present ? undefined : 'NAME_INPUT_MISSING',
      baseline: baselineHolder.value,
      baseline_valid: baselineHolder.value !== null,
      facts,
    }
  })

  await runStep(ctx, 'blank-save-rejected', async () => {
    // 写值前置（审查 P1-1）：清空草稿也是写值——基线无效不写（无法保证可还原）。
    const pre = await renamePreconditions(ctx, baselineHolder.value, 'blank-save-rejected')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts }
    }
    await scrollIntoViewSelector(ctx, NAME_INPUT)
    await clearInput(ctx, NAME_INPUT)
    const factsAfterClear = await readNameFacts(ctx)
    if (!factsAfterClear.save_visible) {
      await shot(ctx, 'blank-save-rejected', 'no-save-button')
      return { verdict: 'failed', code: 'SAVE_BUTTON_NOT_DIRTY', facts_after_clear: factsAfterClear }
    }
    await clickSelector(ctx.main, NAME_SAVE, 10_000)
    const deadline = Date.now() + 8_000
    let facts = await readNameFacts(ctx)
    while (!facts.error && Date.now() < deadline) {
      await sleep(300)
      facts = await readNameFacts(ctx)
    }
    await shot(ctx, 'blank-save-rejected', 'error')
    const textOk = facts.error === blankError
    const placedOk = facts.error_in_section === true && facts.input_in_section === true
    const allOk = textOk && placedOk && facts.input_destructive === true
    return {
      verdict: allOk ? 'passed' : 'failed',
      code: !allOk ? (!facts.error ? 'NO_ERROR_SHOWN'
        : !textOk ? 'ERROR_TEXT_MISMATCH'
          : !placedOk ? 'ERROR_MISPLACED' : 'INPUT_NOT_DESTRUCTIVE') : undefined,
      facts,
      error_expected: blankError,
    }
  })

  await runStep(ctx, 'retry-after-blank-succeeds', async () => {
    const retryValue = 'IDNT625测丙'
    const pre = await renamePreconditions(ctx, baselineHolder.value, 'retry-after-blank-succeeds')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts, retry_value: retryValue }
    }
    await setActiveNameThroughUi(ctx, retryValue)
    // 保存成功 → 登记信号兜底待还原项（审查 P1-2）。
    pendingNameRestore = { ctx, baseline: pre.baseline }
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'retry-after-blank-succeeds', 'saved')
    return {
      verdict: facts.value === retryValue && !facts.error ? 'passed' : 'failed',
      code: facts.value === retryValue && !facts.error ? undefined : 'RETRY_FAILED',
      value_after: facts.value,
      error_after: facts.error,
    }
  })

  await runStep(ctx, 'overlong-save-rejected', async () => {
    const tooLong = 'IDNT625超长' + '字'.repeat(56) // 9 + 56 = 65 字 > 64 上限
    if (tooLong.length !== 65) throw new LiveAdminError('INTERNAL', `超长样本长度不是 65：${tooLong.length}`, 1)
    const pre = await renamePreconditions(ctx, baselineHolder.value, 'overlong-save-rejected')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts }
    }
    await scrollIntoViewSelector(ctx, NAME_INPUT)
    await replaceInputValue(ctx, NAME_INPUT, tooLong)
    const typed = await readNameFacts(ctx)
    if (!typed.save_visible) {
      await shot(ctx, 'overlong-save-rejected', 'no-save-button')
      return { verdict: 'failed', code: 'SAVE_BUTTON_NOT_DIRTY', facts_typed: typed }
    }
    await clickSelector(ctx.main, NAME_SAVE, 10_000)
    const deadline = Date.now() + 8_000
    let facts = await readNameFacts(ctx)
    while (!facts.error && Date.now() < deadline) {
      await sleep(300)
      facts = await readNameFacts(ctx)
    }
    await shot(ctx, 'overlong-save-rejected', 'error')
    const textOk = facts.error === tooLongError
    const placedOk = facts.error_in_section === true
    return {
      verdict: textOk && placedOk ? 'passed' : 'failed',
      code: !facts.error ? 'NO_ERROR_SHOWN'
        : !textOk ? 'ERROR_TEXT_MISMATCH'
          : !placedOk ? 'ERROR_MISPLACED' : undefined,
      facts,
      error_expected: tooLongError,
      typed_length: typed.value_length,
      note: '本地校验上限 64 字（输入框 maxlength=128 是基线遗留，不按 128 断言）',
    }
  })

  await runStep(ctx, 'retry-after-overlong-succeeds', async () => {
    const retryValue = 'IDNT625测丁'
    const pre = await renamePreconditions(ctx, baselineHolder.value, 'retry-after-overlong-succeeds')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts, retry_value: retryValue }
    }
    await setActiveNameThroughUi(ctx, retryValue)
    pendingNameRestore = { ctx, baseline: pre.baseline }
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'retry-after-overlong-succeeds', 'saved')
    return {
      verdict: facts.value === retryValue && !facts.error ? 'passed' : 'failed',
      code: facts.value === retryValue && !facts.error ? undefined : 'RETRY_FAILED',
      value_after: facts.value,
    }
  })

  await runStep(ctx, 'network-failure-save', async () => {
    // 写值前置（审查 P1-1）：夹具期间要写「IDNT625测戊」，基线无效不写。
    const pre = await renamePreconditions(ctx, baselineHolder.value, 'network-failure-save')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts }
    }
    const configFile = join(ctx.instanceDir, 'config', 'config.json')
    if (!existsSync(configFile)) {
      return { verdict: 'not_run', code: 'CONFIG_FILE_MISSING', note: '实例 config.json 不在，断网面无法做夹具' }
    }
    const original = readFileSync(configFile, 'utf8')
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(original) as Record<string, unknown>
    } catch {
      return { verdict: 'not_run', code: 'CONFIG_PARSE_FAILED' }
    }
    const originalAdminUrl = parsed['adminUrl']
    // 夹具：把隔离实例的 adminUrl 指向本机黑洞端口（连接拒绝 → NETWORK_ERROR）。
    parsed['adminUrl'] = 'http://127.0.0.1:1/'
    writeFileSync(configFile, JSON.stringify(parsed, null, 2), { mode: 0o600 })
    pendingConfigFixture = { file: configFile, original, originalAdminUrl }
    let failureObserved: { error: string | null; facts: NameFieldFacts } | null = null
    let threw: unknown = null
    let fixtureRestore: { ok: boolean; detail: string } = { ok: false, detail: 'not run' }
    try {
      try {
        await setActiveNameThroughUi(ctx, 'IDNT625测戊')
      } catch (error) {
        threw = error
      }
      const facts = await readNameFacts(ctx)
      failureObserved = { error: facts.error, facts }
    } finally {
      // 还原 adminUrl（无论成败都要还；信号路径由 restoreConfigFixtureOnSignal 兜底）。
      pendingConfigFixture = null
      fixtureRestore = restoreConfigFixture(configFile, original, originalAdminUrl)
      if (!fixtureRestore.ok) {
        // 审查 P1-5：还原未确认 → 记还原问题（进程退出码 3）并抛错，不静默。
        ctx.restoreIssues.push(`network-failure-save 黑洞夹具还原未确认：${fixtureRestore.detail}`)
        throw new LiveAdminError('CONFIG_RESTORE_FAILED', `黑洞夹具还原未确认：${fixtureRestore.detail}`, 1)
      }
      await sleep(600)
    }
    await shot(ctx, 'network-failure-save', 'error')
    if (threw === null) {
      return {
        verdict: 'not_run',
        code: 'BLACKHOLE_INEFFECTIVE',
        facts: failureObserved?.facts,
        fixture_restore: fixtureRestore,
        note: 'adminUrl 指黑洞后保存仍成功——客户端没有按文件现读 adminUrl，断网面在本构建无法用该夹具触发，记 not_run',
      }
    }
    // 审查 P2：红字文案匹配入判定——非空即 passed 改掉，必须等于期望网络错误文案。
    const errorObserved = failureObserved?.error ?? null
    const errorOk = errorObserved !== null && errorObserved.length > 0 && errorObserved === networkError
    const placedOk = failureObserved?.facts.error_in_section === true
    return {
      verdict: errorOk && placedOk ? 'passed' : 'failed',
      code: !errorOk ? (errorObserved === null || errorObserved.length === 0 ? 'NO_ERROR_SHOWN' : 'ERROR_TEXT_MISMATCH')
        : !placedOk ? 'ERROR_MISPLACED' : undefined,
      error_observed: errorObserved,
      error_expected_network_copy: networkError,
      error_matches_network_copy: errorObserved === networkError,
      fixture_restore: fixtureRestore,
      facts: failureObserved?.facts,
    }
  })

  await runStep(ctx, 'retry-after-network-failure', async () => {
    // 失败后重试：当前草稿还在（IDNT625测戊），保存钮应仍可见；直接再点保存。
    // 本步会把「IDNT625测戊」保存成功（写值）——同样受基线前置与信号登记约束。
    const pre = await renamePreconditions(ctx, baselineHolder.value, 'retry-after-network-failure')
    if (!pre.ok) {
      return { verdict: 'not_run', code: pre.code, note: pre.note, facts: pre.facts }
    }
    const factsBefore = await readNameFacts(ctx)
    if (!factsBefore.save_visible) {
      // 草稿不在：重新填一次再保存（仍是「失败后可重试成功」的面）。
      await setActiveNameThroughUi(ctx, 'IDNT625测戊')
    } else {
      await clickSelector(ctx.main, NAME_SAVE, 10_000)
      const deadline = Date.now() + 15_000
      for (;;) {
        const facts = await readNameFacts(ctx)
        if (facts.error) throw new LiveAdminError('INPUT_VALUE_MISMATCH', `重试保存仍被拒：${facts.error}`, 1)
        if (!facts.save_visible) break
        if (Date.now() >= deadline) throw new LiveAdminError('INPUT_VALUE_MISMATCH', '重试保存未完成（保存钮 15 秒未消失）', 1)
        await sleep(400)
      }
    }
    pendingNameRestore = { ctx, baseline: pre.baseline }
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'retry-after-network-failure', 'saved')
    return {
      verdict: facts.value === 'IDNT625测戊' && !facts.error ? 'passed' : 'failed',
      code: facts.value === 'IDNT625测戊' && !facts.error ? undefined : 'RETRY_FAILED',
      value_after: facts.value,
      error_after: facts.error,
    }
  })

  await runStep(ctx, 'restore-baseline', async () => {
    if (!baselineHolder.value) {
      return { verdict: 'not_run', code: 'BASELINE_MISSING', restore_pending: false, note: '无有效基线——写值前置已拦下、姓名未动过，还原步不执行' }
    }
    const pre = await renamePreconditions(ctx, baselineHolder.value, 'restore-baseline')
    if (!pre.ok) {
      ctx.restoreIssues.push(`restore-baseline ${pre.code}`)
      return { verdict: 'failed', code: pre.code, note: pre.note, facts: pre.facts, restore_pending: true }
    }
    try {
      await setActiveNameThroughUi(ctx, baselineHolder.value.value)
    } catch (error) {
      ctx.restoreIssues.push('restore-baseline 保存还原值抛错')
      throw error
    }
    pendingNameRestore = null
    const facts = await readNameFacts(ctx)
    await shot(ctx, 'restore-baseline', 'restored')
    const ok = facts.value === baselineHolder.value.value
    if (!ok) ctx.restoreIssues.push('restore-baseline RESTORE_MISMATCH')
    return {
      verdict: ok ? 'passed' : 'failed',
      code: ok ? undefined : 'RESTORE_MISMATCH',
      restored_to: facts.value,
      baseline: baselineHolder.value.value,
      restore_pending: !ok,
    }
  })
}

// ------------------------------------------------------------------ NM-07

async function scenarioNm07(ctx: RunContext): Promise<void> {
  // 退役文案（locale 已删键，按字面断言 DOM 全文不出现）。
  const RETIRED_TEXTS = ['在企业空间中的姓名', '你还没有加入任何企业空间']

  await runStep(ctx, 'open-settings-via-menu', async () => {
    await openSettingsViaMenu(ctx)
    const facts = await readNameFacts(ctx)
    return {
      verdict: facts.input_count === 1 ? 'passed' : 'failed',
      code: facts.input_count === 1 ? undefined : 'NAME_INPUT_COUNT_NOT_1',
      input_count: facts.input_count,
      label_observed: facts.label,
    }
  })

  await runStep(ctx, 'retired-elements-absent', async () => {
    const retiredTestids = await evaluate<string[]>(ctx.main, `(() => {
      return Array.from(document.querySelectorAll('[data-testid^="profile-space-name"]')).map((el) => el.getAttribute('data-testid') || '')
    })()`)
    const retiredTextHits = await evaluate<string[]>(ctx.main, `(() => {
      const wanted = ${JSON.stringify(RETIRED_TEXTS)}
      const text = document.body.textContent || ''
      return wanted.filter((t) => text.includes(t))
    })()`)
    await shot(ctx, 'retired-elements-absent', 'dom-check')
    const fullPage = await ctx.main.cdp.send<{ data: string }>(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: true },
      ctx.main.sessionId,
      30_000,
    ).catch(() => null)
    if (fullPage) {
      const dir = join(ctx.dir, 'shots')
      ensureDir(dir)
      writeFileSync(join(dir, 'retired-elements-absent-full-page.png'), Buffer.from(fullPage.data, 'base64'), { mode: 0o600 })
    }
    const passed = retiredTestids.length === 0
    return {
      verdict: passed ? 'passed' : 'failed',
      code: retiredTestids.length > 0 ? 'RETIRED_ROW_TESTIDS_PRESENT' : undefined,
      retired_testids: retiredTestids,
      retired_text_hits_auxiliary: retiredTextHits,
      retired_texts_checked: RETIRED_TEXTS,
      note: '主断言=旧「在企业空间中的姓名」列表行（profile-space-name-* testid）整页 DOM 全无；中文文案命中降级为辅助证据（locale 文案可漂移，不入判定）',
    }
  })
}

// ------------------------------------------------------------------ run 子命令

const SCENARIOS = ['nm01', 'nm02', 'nm03', 'nm04', 'nm05', 'nm06', 'nm07'] as const
type ScenarioName = (typeof SCENARIOS)[number]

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

async function cmdRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv)
  const repoRoot = defaultRepoRoot()
  const instance = parseCount(requireFlag(flags, 'instance'), '--instance', 99_999)
  const instanceRoot = requireFlag(flags, 'instance-root')
  const evidenceDir = resolve(requireFlag(flags, 'evidence-dir'))
  const scenarioRaw = requireFlag(flags, 'scenario').toLowerCase()
  if (!(SCENARIOS as readonly string[]).includes(scenarioRaw)) {
    throw new LiveAdminError('USAGE_ERROR', `--scenario 只支持 ${SCENARIOS.join('|')}，收到：${scenarioRaw}`, 2)
  }
  const scenario = scenarioRaw as ScenarioName
  const projectId = flags.get('project-id')?.trim() || null
  const renameTo = flags.get('rename-to')?.trim() || null
  // 审查 P2：--rename-to 必须带 IDNT625 前缀（验收数据卫生，改名痕迹可辨识）。
  if (renameTo !== null && !renameTo.startsWith('IDNT625')) {
    throw new LiveAdminError('USAGE_ERROR', `--rename-to 必须带 IDNT625 前缀（验收数据卫生），收到：${renameTo}`, 2)
  }
  const spaceName = flags.get('space-name')?.trim() || null
  const spaceName2 = flags.get('space-name-2')?.trim() || null
  const turnTimeoutMs = flags.has('turn-timeout-ms')
    ? parseCount(requireFlag(flags, 'turn-timeout-ms'), '--turn-timeout-ms', 30 * 60_000)
    : TURN_TIMEOUT_MS
  const debugPort = flags.has('debug-port') ? parseCount(requireFlag(flags, 'debug-port'), '--debug-port', 65_535) : null

  assertOutsideRepo(evidenceDir, repoRoot, '证据目录')
  const pointer: SessionPointer = readSessionPointer(repoRoot, instance, instanceRoot)
  requireStagingSession(pointer.session)

  const dir = join(evidenceDir, 'poo625', scenario)
  ensureDir(dir)

  const { cdp, main } = await connectMain(pointer.session)
  const summary: Record<string, unknown> = {
    schema_version: 1,
    journey: 'poo625-name',
    scenario: `NM-${scenario.slice(2).toUpperCase()}`,
    status: 'running',
    instance,
    instance_root: instanceRoot,
    instance_dir: pointer.instanceDir,
    project_id: projectId,
    rename_to: renameTo,
    space_name: spaceName,
    space_name_2: spaceName2,
    debug_port: debugPort,
    started_at: new Date().toISOString(),
    repo_head: pointer.session.head,
    steps: {} as Record<string, StepOutcome>,
    notes: [] as string[],
  }
  const ctx: RunContext = {
    main,
    bundle: { language: '', file: '', primary: {}, fallback: {} },
    dir,
    instanceDir: pointer.instanceDir,
    scenario,
    projectId,
    renameTo,
    spaceName,
    spaceName2,
    turnTimeoutMs,
    steps: {},
    summary,
    restoreIssues: [],
    persist: () => {
      summary.steps = { ...ctx.steps }
      summary.finished_at = new Date().toISOString()
      writePrivateJson(join(dir, 'summary.json'), summary)
    },
  }

  // 信号兜底（审查 P1-2）：SIGINT/SIGTERM 先尽力还原（黑洞夹具+姓名）再退出。
  let cdpClosed = false
  const disposeSignalHandlers = installSignalRestoreHandlers(summary, () => ctx.persist(), () => cdpClosed)

  try {
    const probe = await evaluate<{ lng: string | null; nav: string }>(main, `(() => ({
      lng: window.localStorage.getItem('i18nextLng'),
      nav: (navigator && navigator.language) || '',
    }))()`)
    const detected = probe.lng?.trim() || probe.nav || 'en'
    ctx.bundle = loadLocaleBundle(repoRoot, detected)
    summary.locale = { detected_language: detected, resolved_language: ctx.bundle.language, file: ctx.bundle.file }
    ctx.persist()

    switch (scenario) {
      case 'nm01': await scenarioNm01(ctx); break
      case 'nm02': await scenarioNm02(ctx); break
      case 'nm03': await scenarioNm03(ctx); break
      case 'nm04': await scenarioNm04(ctx); break
      case 'nm05': await scenarioNm05(ctx); break
      case 'nm06': await scenarioNm06(ctx); break
      case 'nm07': await scenarioNm07(ctx); break
    }
    summary.status = 'finished'
  } catch (error) {
    summary.status = 'aborted'
    summary.error = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400)
    throw error
  } finally {
    disposeSignalHandlers()
    // 收尾：收起设置页签、回首页（不留设置页为活动页签）。
    await evaluate(main, `(() => {
      const tab = document.querySelector('[data-testid="topbar-tab"][data-tab-type="settings"]')
      if (!tab) return false
      const btn = tab.querySelector('button')
      if (!btn) return false
      btn.click()
      return true
    })()`).catch(() => undefined)
    await goHome(main).catch(() => undefined)
    cdpClosed = true
    cdp.close()
    ctx.persist()
  }

  const outcomes = Object.values(ctx.steps)
  const failed = outcomes.filter((step) => step.verdict === 'failed')
  const notRun = outcomes.filter((step) => step.verdict === 'not_run')
  const notApplicable = outcomes.filter((step) => step.verdict === 'not_applicable_on_this_build')
  // 还原未确认汇总（审查 P1-1/P1-2/P1-5）：还原步 failed，或 not_run 且数据可能
  // 已动（restore_pending）→ 进程退出码 3，不静默；基线缺失这类「确实没动过」
  // 的 not_run 还原不算（步骤里 restore_pending=false）。
  const RESTORE_STEP_NAMES = ['restore-name', 'restore-enterprise-name', 'restore-baseline', 'restore-initial-space', 'avatar-reset-restore']
  const restoreIssues = [...ctx.restoreIssues]
  for (const step of outcomes) {
    if (!RESTORE_STEP_NAMES.includes(step.name)) continue
    if (step.verdict === 'failed') restoreIssues.push(`${step.name}: ${step.code ?? 'failed'}`)
    else if (step.verdict === 'not_run' && step.restore_pending === true) restoreIssues.push(`${step.name}: ${step.code ?? 'not_run'}`)
  }
  const reportLines: string[] = [
    `poo625-name journey 报告（POO-625 姓名跟随当前空间，场景 ${summary.scenario}）`,
    `language=${ctx.bundle.language}（${ctx.bundle.file}） instance=${instance}`,
    `project_id=${ctx.projectId ?? '-'} started_at=${String(summary.started_at)} finished_at=${String(summary.finished_at)}`,
    '',
    '步骤：',
  ]
  for (const step of outcomes) {
    reportLines.push(`  [${step.verdict.toUpperCase()}] ${step.name}${step.code ? ` code=${step.code}` : ''}（${step.elapsed_seconds ?? '?'}s）result.json=steps/${step.name}/result.json`)
  }
  if (restoreIssues.length > 0) {
    reportLines.push('', '还原未确认（退出码 3）：')
    for (const issue of restoreIssues) reportLines.push(`  - ${issue}`)
  }
  const notes = outcomes.filter((step) => typeof step.note === 'string').map((step) => `${step.name}: ${step.note}`)
  if (notes.length > 0) {
    reportLines.push('', '备注：')
    for (const note of notes) reportLines.push(`  - ${note}`)
  }
  const reportFile = join(dir, 'report.txt')
  writeFileSync(reportFile, `${redactSecrets(reportLines.join('\n'))}\n`, { mode: 0o600 })

  summary.restore_issues = restoreIssues
  ctx.persist()
  console.log(JSON.stringify({
    ok: failed.length === 0 && restoreIssues.length === 0,
    phase: 'poo625-name',
    scenario: summary.scenario,
    language: ctx.bundle.language,
    failed_steps: failed.map((step) => ({ name: step.name, code: step.code ?? null })),
    not_run_steps: notRun.map((step) => ({ name: step.name, code: step.code ?? null })),
    not_applicable_steps: notApplicable.map((step) => ({ name: step.name, code: step.code ?? null })),
    restore_unconfirmed: restoreIssues,
    evidence_dir: dir,
    report: reportFile,
  }))
  // 退出码：还原未确认=3（数据卫生优先）；其余产品步未过=1；全过=0。
  process.exitCode = restoreIssues.length > 0 ? 3 : failed.length === 0 ? 0 : 1
}

const USAGE = '用法：bun apps/electron/e2e/live-admin/journeys/poo625-name.ts run --scenario nm01|..|nm07 --instance <N> --instance-root <目录> --evidence-dir <目录> [--project-id <ID>] [--rename-to <IDNT625 前缀新名>] [--space-name <企业空间名>] [--space-name-2 <第二企业空间名>] [--debug-port <端口>] [--turn-timeout-ms <毫秒>]（实例先 launch.ts/login.ts 起好登好；evidence-dir 必须在工作树之外；--rename-to 必须带 IDNT625 前缀）'

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] ?? ''
  log(`子命令 ${subcommand || '(缺)'} 开始`)
  try {
    if (subcommand === 'run') await cmdRun(argv.slice(1))
    else throw new LiveAdminError('USAGE_ERROR', `未知子命令：${subcommand || '(缺)'}`, 2, USAGE)
  } catch (error) {
    const code = error instanceof LiveAdminError ? error.code : 'INTERNAL_ERROR'
    const message = redactSecrets(error instanceof Error ? error.message : String(error))
    console.log(JSON.stringify({ ok: false, code, message }))
    console.error(`${LOG_PREFIX} 失败 ${code}：${message}`)
    process.exitCode = error instanceof LiveAdminError ? error.exitCode : 1
  }
}

if (import.meta.main) await main()
