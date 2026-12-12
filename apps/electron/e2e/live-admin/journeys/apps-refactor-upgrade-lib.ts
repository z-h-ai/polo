// POO-339 升级兼容阶段 — 共享助手库。
// 场景：APPNAME-07（升级前生成的应用卡片 / 已固定的本机应用 / 已保存的空间应用，
// 升级后照常打开，不需要迁移）与 APPSKILL-10（升级后用户目录 genui.md 被新版本覆盖）。
// 本文件只放可复用助手：文档指纹与覆盖判定、首页「我的应用」读数与判定、会话卡片判定、
// 右栏页签与画布目标判定、提示/toast 快照判定、备份还原、换构建原地拉起、干净退出、
// conclude 判定（纯函数）。CLI 在 apps-refactor-upgrade.ts。
//
// 与 apps-refactor.ts 那套旅程的关系：只 import 已导出的助手（只读使用，不改那个文件）；
// 没导出的助手（sha256 文件指纹、包装入口安装、按标题开会话等）在本文件自写一份。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；文件一律 0600；
// 证据目录必须在仓库之外；绝不按进程名杀进程，只按自己记下的 pid 收拾自己拉起的进程。
// 红线（升级特有）：不用 launch.ts 启动/stop 本实例（那会整目录删了重建）；
// 备份目录只读；config / credentials / home / user-data 四个目录是「升级前的用户数据」，
// 换构建时一个都不碰。

import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  CdpClient,
  CdpError,
  attachMainWindow,
  clickAt,
  evaluate,
  fetchBrowserWsUrl,
  listTargets,
  redactSecrets,
  sleep,
  type CdpSession,
  type CdpTargetInfo,
} from '../cdp.ts'
import {
  buildChildEnv,
  commandLineOf,
  LiveAdminError,
  processesWithMarker,
  type SessionInfo,
} from '../launch.ts'
import {
  enterProject,
  LABELS,
  readSessionPointer,
  type SessionPointer,
} from './apps-refactor-lib.ts'

// ------------------------------------------------------------------ 常量

export const LOG_PREFIX = '[apps-refactor-upgrade]'

/** 本轮升级验收的固定素材（都可用 CLI 参数覆盖；证据目录必须在工作树之外）。 */
export const UPGRADE_DEFAULTS = {
  instance: 973,
  /** 工作副本实例根（工作副本 = <instanceRoot>/instance-973）。 */
  instanceRoot: '/Users/wow/polo-acceptance-poo339-upg',
  /** 旧版本数据的备份（只读来源，绝不改动）。 */
  backupInstanceDir: '/Users/wow/polo-acceptance-poo339-upgold/instance-973',
  /** 新版本候选构建的工作树（只读）。 */
  newBuildRoot: '/Users/wow/project/z-h-ai/polo-dir/.task/scratch/cand-341',
  /** 新版启动包装脚本模板（由新版启动脚本生成的同一份）。 */
  wrapperTemplate: '/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-339/20261212-integration/upgrade/launch-wrapper.new-template.cjs',
  /** 新构建产物 main.cjs 的期望 sha256（switch 前重新计算核对，不一致就不动任何东西）。 */
  newMainSha256: 'b225d3d88b11aabe469145af561657b3b3d817d44058263de3cf43271664aefd',
  projectId: 'prj_8004c9d9-bcf4-4c01-ba19-dfa85a7116ee',
  workspaceDir: 'my-workspace',
  sessionId: '261212-apt-leaf',
  sessionTitle: '随机密码生成器工具',
  /** 旧版会话内生成、点过「固定到标签页」的应用（旧版「保存到本机」）。 */
  appIdLocal: 'app-mxknax5k-c781b3b9',
  /** 旧版会话内生成、点过「保存到我的应用」的应用（旧版「保存到空间」，未发布）。 */
  appIdSpace: 'app-mxkncdpd-7eba551b',
  /** 两个应用的标题（首页卡片与会话名都用它对号）。 */
  appLocalTitle: '随机密码生成器',
  appSpaceTitle: 'BMI 计算器',
} as const

/** 升级阶段用到的选择器（只收本阶段新用到的；其余复用 apps-refactor-lib 的 SELECTORS）。 */
export const UPGRADE_SELECTORS = {
  loginStep: '[data-testid="admin-login-step"]',
  homeAppsTitle: '[data-testid="home-apps-title"]',
  spaceSelectScreen: '[data-testid="product-space-select-screen"]',
  homeMyAppsCount: '[data-testid="home-my-apps-count"]',
  homeMyAppCard: '[data-testid="home-myapp-card"]',
  projectCard: (projectId: string) => `[data-testid="home-project-card"][data-product-space-id="${projectId}"]`,
  /** 右栏页签（页签 id 是 canvas:<sessionId>:<appId>，只能前缀匹配）。 */
  paneTabFor: (sessionId: string, appId: string) => `[data-testid^="browser-area-tab-canvas:${sessionId}:${appId}"]`,
  nativeCanvasSurface: '[data-testid="native-canvas-surface"]',
  genuiPlaceholder: '[data-genui-canvas-placeholder]',
  alertRole: '[role="alert"], [role="alertdialog"]',
  toasts: '[data-sonner-toast]',
} as const

/** 应用加载失败的文字特征（旧版卡片打不开时页面会出现的话）。 */
export const APP_LOAD_ERROR_PATTERN = /此应用无法加载|无法加载|加载失败|加载错误|应用不可用/

// ------------------------------------------------------------------ 纯函数：文档指纹与覆盖判定（APPSKILL-10）

/** 数不重叠出现次数（"canvas app" 这类固定子串）。 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export interface DocsFingerprint {
  sha256: string
  bytes: number
  canvas_app_occurrences: number
}

/** 文档指纹：sha256、字节数（UTF-8）与 "canvas app" 出现次数。 */
export function docsFingerprint(text: string): DocsFingerprint {
  return {
    sha256: sha256Text(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    canvas_app_occurrences: countOccurrences(text, 'canvas app'),
  }
}

export interface DocOverrideJudgment {
  differs_from_old: boolean
  matches_new_build: boolean
  canvas_app_gone: boolean
  passed: boolean
  observed: string
}

/**
 * APPSKILL-10 的核心判定（纯函数，单测覆盖）：
 * 当前文档指纹 ≠ 旧版基线，且 = 新构建自带文档，且不再出现 "canvas app" 才算过。
 */
export function judgeDocOverride(
  current: DocsFingerprint,
  newBuild: DocsFingerprint,
  oldBaseline: DocsFingerprint,
): DocOverrideJudgment {
  const differsFromOld = current.sha256 !== oldBaseline.sha256
  const matchesNewBuild = current.sha256 === newBuild.sha256
  const canvasGone = current.canvas_app_occurrences === 0
  const passed = differsFromOld && matchesNewBuild && canvasGone
  const observed = [
    `当前 sha256=${current.sha256.slice(0, 12)}（${current.bytes}B，canvas app ×${current.canvas_app_occurrences}）`,
    `旧版 sha256=${oldBaseline.sha256.slice(0, 12)}（${oldBaseline.bytes}B，canvas app ×${oldBaseline.canvas_app_occurrences}）`,
    `新构建 sha256=${newBuild.sha256.slice(0, 12)}（${newBuild.bytes}B，canvas app ×${newBuild.canvas_app_occurrences}）`,
  ].join('；')
  return { differs_from_old: differsFromOld, matches_new_build: matchesNewBuild, canvas_app_gone: canvasGone, passed, observed }
}

export interface DocsSyncReading {
  /** 用户目录 config/docs 下的 .md 文档数。 */
  user_docs_total: number
  /** 与新构建 resources/docs 同名且 sha 一致的文档数（客户端启动后同步覆盖了的）。 */
  matched_new_build: number
  /** 同名但内容不一致的文档名。 */
  mismatched: string[]
  /** 用户目录有而新构建没有的文档名。 */
  user_only: string[]
}

/** 逐个比对用户目录文档与新构建自带文档（判断客户端是否同步了别的文档）。 */
export function compareDocsDirs(userDir: string, newBuildDir: string): DocsSyncReading {
  const readNames = (dir: string): string[] => {
    try {
      return readdirSync(dir).filter((name) => name.endsWith('.md')).sort()
    } catch { return [] }
  }
  const userNames = readNames(userDir)
  const buildNames = new Set(readNames(newBuildDir))
  const mismatched: string[] = []
  let matched = 0
  for (const name of userNames) {
    if (!buildNames.has(name)) continue
    try {
      const same = sha256Text(readFileSync(join(userDir, name), 'utf8')) === sha256Text(readFileSync(join(newBuildDir, name), 'utf8'))
      if (same) matched += 1
      else mismatched.push(name)
    } catch { mismatched.push(name) }
  }
  return {
    user_docs_total: userNames.length,
    matched_new_build: matched,
    mismatched,
    user_only: userNames.filter((name) => !buildNames.has(name)),
  }
}

// ------------------------------------------------------------------ 纯函数：首页「我的应用」判定（APPNAME-07 之一）

export interface HomeMyAppsReading {
  section_present: boolean
  count_badge: string | null
  /** 本机项元素的全部 testid（home-myapp-local- 前缀，含卡片本体与 open/remove 按钮）。 */
  local_entry_testids: string[]
  /** 本机项的「打开」按钮 testid（home-myapp-local-open-<条目id>）。 */
  local_open_testids: string[]
  /** 分区里全部应用卡片的明细（identity、标题、卡内徽标、是否带本机标记）。 */
  cards: Array<{ identity: string; title: string; badge_testids: string[]; has_local_marker: boolean }>
  /** 「已保存到空间」徽标的完整 testid（home-myapp-badge-saved-<条目id>）。 */
  saved_badge_testids: string[]
  /** 分区正文摘录（写观察用）。 */
  section_text: string
}

/** 本机卡片本体（排除 open/remove 按钮元素）。 */
export function localCardTestids(reading: HomeMyAppsReading): string[] {
  return reading.local_entry_testids.filter((t) => !/^home-myapp-local-(open|remove)-/.test(t))
}

/** 空间保存卡（卡内带 saved 徽标的卡片）。 */
export function savedCards(reading: HomeMyAppsReading): Array<{ identity: string; title: string }> {
  return reading.cards
    .filter((card) => card.badge_testids.some((b) => /^home-myapp-badge-saved-/.test(b)))
    .map((card) => ({ identity: card.identity, title: card.title }))
}

export interface HomeMyAppsJudgment {
  passed: boolean
  local_present: boolean
  local_open_present: boolean
  saved_present: boolean
  count_matches: boolean
  observed: string
}

/**
 * 首页「我的应用」分区判定（纯函数，单测覆盖）。
 * 实测 DOM 事实（2026-12-12 候选构建）：本机项 testid 内嵌本地条目键 gen-ui-app-<appId>，
 * 空间徽标 testid 内嵌空间条目 uuid（不是 appId）；所以：
 * - 本机项按 testid 是否包含 appId 对号，「打开」按钮同理；
 * - 空间保存卡按「卡内带 saved 徽标且卡片标题是已知的应用标题」对号；
 * - 计数徽标 = 本机卡数 + 空间保存卡数。
 */
export function judgeHomeMyApps(
  reading: HomeMyAppsReading,
  expected: { local: string; space: string; localTitle: string; spaceTitle: string },
): HomeMyAppsJudgment {
  const localCardsNow = localCardTestids(reading)
  const localPresent = localCardsNow.some((t) => t.includes(expected.local))
  const localOpenPresent = reading.local_open_testids.some((t) => t.includes(expected.local))
  const saved = savedCards(reading)
  const savedPresent = saved.some((card) => card.title.includes(expected.spaceTitle))
  const localTitleSeen = reading.section_text.includes(expected.localTitle)
  const expectedCount = localCardsNow.length + saved.length
  const countBadge = reading.count_badge === null ? null : Number.parseInt(reading.count_badge, 10)
  const countMatches = countBadge !== null && !Number.isNaN(countBadge) && countBadge === expectedCount
  const passed = reading.section_present && localPresent && localOpenPresent && savedPresent && countMatches
  const observed = [
    `分区${reading.section_present ? '在' : '缺失'}`,
    `本机项（${expected.local}）=${localPresent ? '在' : '缺'}，「打开」按钮=${localOpenPresent ? '在' : '缺'}，标题「${expected.localTitle}」${localTitleSeen ? '见' : '未见'}于分区正文`,
    `空间保存卡（标题含「${expected.spaceTitle}」）=${savedPresent ? '在' : '缺'}（${saved.length} 张，badge=${reading.saved_badge_testids.join('、') || '无'}）`,
    `计数徽标=${reading.count_badge ?? '无'}，本机 ${localCardsNow.length} 张 + 空间 ${saved.length} 张 = 期望 ${expectedCount}`,
  ].join('；')
  return { passed, local_present: localPresent, local_open_present: localOpenPresent, saved_present: savedPresent, count_matches: countMatches, observed }
}

// ------------------------------------------------------------------ 纯函数：会话内应用卡片判定（APPNAME-07 之二）

export interface SessionWebviewFact {
  appId: string | null
  src_tail: string
}

export interface SessionCardsJudgment {
  passed: boolean
  local_inline: boolean
  space_inline: boolean
  placeholders: string[]
  error_text_found: boolean
  error_matches: string[]
  observed: string
}

/**
 * 会话线程里两张旧版应用卡片都照常内嵌渲染（纯函数，单测覆盖）：
 * 每个指定 appId 都有 webview（readThread 的 webviews 只在 src 匹配
 * /genui-apps/<appId>/index.html 时才带 appId，src_tail 仅作证据摘录）、
 * 没有占位条（data-genui-canvas-placeholder）、正文没有「此应用无法加载」类错误。
 */
export function judgeSessionCards(
  webviews: SessionWebviewFact[],
  placeholders: string[],
  threadText: string,
  expected: { local: string; space: string },
): SessionCardsJudgment {
  const inline = (appId: string): boolean =>
    webviews.some((w) => w.appId === appId) && !placeholders.includes(appId)
  const localInline = inline(expected.local)
  const spaceInline = inline(expected.space)
  const errorMatches = [...new Set((threadText.match(APP_LOAD_ERROR_PATTERN) ?? []).slice(0, 5))]
  const errorFound = errorMatches.length > 0
  const passed = localInline && spaceInline && !errorFound
  const seenIds = webviews.map((w) => w.appId).filter(Boolean)
  const observed = [
    `webview ${webviews.length} 个（${seenIds.join('、') || '无'}）`,
    `本机应用内嵌=${localInline ? '是' : '否'}，空间应用内嵌=${spaceInline ? '是' : '否'}`,
    `占位条=${placeholders.length > 0 ? placeholders.join('、') : '无'}`,
    `加载错误文字=${errorFound ? errorMatches.join('、') : '无'}`,
  ].join('；')
  return { passed, local_inline: localInline, space_inline: spaceInline, placeholders, error_text_found: errorFound, error_matches: errorMatches, observed }
}

// ------------------------------------------------------------------ 纯函数：右栏页签与画布目标判定（APPNAME-07 之三）

export interface TargetUrlFact {
  type: string
  url: string
}

export interface PaneOpenJudgment {
  passed: boolean
  tab_present: boolean
  native_surface: boolean
  canvas_target: boolean
  canvas_url_tail: string | null
  observed: string
}

/**
 * 「在右侧打开」后的右栏判定（纯函数，单测覆盖）：
 * 页签 canvas:<sessionId>:<appId> 在、原生载体占位在、
 * 且该应用的 webview 目标 URL 含 /genui-apps/<appId>/index.html?poloCard=<appId>-canvas-。
 */
export function judgePaneOpen(
  domFacts: { tab_present: boolean; native_surface: boolean },
  targets: TargetUrlFact[],
  appId: string,
  sessionId: string,
): PaneOpenJudgment {
  const needle = `/genui-apps/${appId}/index.html?poloCard=${appId}-canvas-`
  const hit = targets.find((t) => (t.type === 'webview' || t.type === 'page' || t.type === 'iframe') && t.url.includes(needle))
  const canvasTarget = Boolean(hit)
  const passed = domFacts.tab_present && domFacts.native_surface && canvasTarget
  const observed = [
    `页签=${domFacts.tab_present ? '在' : '缺'}（browser-area-tab-canvas:${sessionId}:${appId}）`,
    `原生载体=${domFacts.native_surface ? '在' : '缺'}`,
    `画布目标=${canvasTarget ? '在' : '缺'}`,
  ].join('；')
  return { passed, tab_present: domFacts.tab_present, native_surface: domFacts.native_surface, canvas_target: canvasTarget, canvas_url_tail: hit ? hit.url.slice(-120) : null, observed }
}

// ------------------------------------------------------------------ 纯函数：提示 / 错误 / 「画布」快照判定（APPNAME-07 之四）

export interface PromptWordHit {
  /** ui=可见界面文字；thread=会话内容（模型/用户消息，不构成界面回归）；hidden=隐藏页签里的内容（不构成界面回归）。 */
  where: 'ui' | 'thread' | 'hidden'
  context: string
}

export interface PromptReading {
  stage: string
  /** 「迁移」出现的上下文片段（任何位置都是发现，where 区分界面/历史会话文本）。 */
  migration_matches: PromptWordHit[]
  /** alert / alertdialog 的文字。 */
  alert_texts: string[]
  /** toast 的文字。 */
  toast_texts: string[]
  /** 「画布」出现事实（按界面/历史会话文本分类）。 */
  canvas_matches: PromptWordHit[]
}

export interface PromptJudgment {
  passed: boolean
  migration_found: boolean
  /** 界面文字（历史会话文本除外）里出现「画布」。 */
  canvas_found: boolean
  observed: string
}

const describeHits = (hits: PromptWordHit[], limit = 4): string =>
  hits.slice(0, limit).map((hit) => `${hit.where === 'ui' ? '界面' : '会话原文'}:${hit.context}`).join(' | ')

/** 汇总各阶段的提示读数（纯函数，单测覆盖）。 */
export function judgePromptReadings(readings: PromptReading[]): PromptJudgment {
  const migrationHits = readings.flatMap((r) => r.migration_matches)
  const alerts = readings.flatMap((r) => r.alert_texts)
  const toasts = readings.flatMap((r) => r.toast_texts)
  const canvasHits = readings.flatMap((r) => r.canvas_matches)
  const migrationFound = migrationHits.length > 0
  const canvasUiHits = canvasHits.filter((hit) => hit.where === 'ui')
  const canvasThreadHits = canvasHits.filter((hit) => hit.where === 'thread')
  const canvasHiddenHits = canvasHits.filter((hit) => hit.where === 'hidden')
  const canvasFound = canvasUiHits.length > 0
  const parts: string[] = []
  for (const reading of readings) {
    const bits: string[] = []
    if (reading.migration_matches.length > 0) bits.push(`迁移提示：${describeHits(reading.migration_matches)}`)
    if (reading.alert_texts.length > 0) bits.push(`alert：${reading.alert_texts.join(' | ')}`)
    if (reading.toast_texts.length > 0) bits.push(`toast：${reading.toast_texts.join(' | ')}`)
    const uiCanvas = reading.canvas_matches.filter((hit) => hit.where === 'ui')
    const threadCanvas = reading.canvas_matches.filter((hit) => hit.where === 'thread')
    const hiddenCanvas = reading.canvas_matches.filter((hit) => hit.where === 'hidden')
    if (uiCanvas.length > 0) bits.push(`「画布」（界面）：${describeHits(uiCanvas)}`)
    if (threadCanvas.length > 0) bits.push(`「画布」（会话内容，不计入）：${describeHits(threadCanvas)}`)
    if (hiddenCanvas.length > 0) bits.push(`「画布」（隐藏页签，不计入）：${hiddenCanvas.length} 处`)
    parts.push(`[${reading.stage}] ${bits.length > 0 ? bits.join('；') : '无提示'}`)
  }
  const observed = `${parts.join('  ；  ')}（汇总：迁移=${migrationFound ? '有' : '无'}，alert ${alerts.length} 条，toast ${toasts.length} 条，「画布」界面 ${canvasUiHits.length} 处 / 会话内容 ${canvasThreadHits.length} 处 / 隐藏页签 ${canvasHiddenHits.length} 处）`
  return {
    passed: !migrationFound && alerts.length === 0 && toasts.length === 0 && !canvasFound,
    migration_found: migrationFound,
    canvas_found: canvasFound,
    observed,
  }
}

// ------------------------------------------------------------------ 纯函数：conclude-upgrade 判定

export interface UpgradeStepOutcome {
  /** 这一步跑没跑（没跑 → not_run）。 */
  ran: boolean
  ok?: boolean
  code?: string | null
}

export interface UpgradeVerifyOutcome extends UpgradeStepOutcome {
  doc_override?: DocOverrideJudgment
  docs_sync?: DocsSyncReading
  home_my_apps?: HomeMyAppsJudgment
  local_app_open?: { passed: boolean; target_seen: boolean; code?: string | null }
  session_cards?: SessionCardsJudgment
  pane_open?: PaneOpenJudgment
  prompts?: PromptJudgment
}

export interface UpgradeSwitchOutcome extends UpgradeStepOutcome {
  relogin_required?: boolean
  landed_on?: string | null
  login_ok?: boolean | null
}

export interface UpgradeConcludeInputs {
  restore?: UpgradeStepOutcome
  switch?: UpgradeSwitchOutcome
  verify?: UpgradeVerifyOutcome | null
  quit?: UpgradeStepOutcome
}

export interface UpgradeConclusion {
  scenario_id: string
  status: 'passed' | 'failed' | 'not_run' | 'not_applicable_on_this_build'
  observed: string
  evidence: string[]
}

/**
 * conclude-upgrade 的判定（纯函数，单测覆盖）。
 * 规矩：只有正向证据才 passed；前置步骤没跑成或证据缺项 → not_run（附原因）；
 * 有正向证据但事实不符 → failed。「升级后需要重新登录」不混进通过判定，
 * 作为 side fact 单列（见 buildConclusionsOutput）。
 */
export function judgeUpgradeConclusions(inputs: UpgradeConcludeInputs): Record<'APPNAME-07' | 'APPSKILL-10', UpgradeConclusion> {
  const gate = (label: string): string | null => {
    if (!inputs.restore?.ran) return 'restore 未跑'
    if (!inputs.switch?.ran || inputs.switch.ok !== true) return `switch 未跑成（${inputs.switch?.code ?? '未跑'}）`
    if (!inputs.verify || !inputs.verify.ran) return `verify 未跑（${inputs.verify?.code ?? '未跑'}）`
    if (inputs.verify.code) return `verify 带错误码 ${inputs.verify.code}（${label}）`
    return null
  }

  // ---- APPSKILL-10：用户目录 genui.md 被新版本覆盖
  let appskill10: UpgradeConclusion
  const gateDoc = gate('APPSKILL-10')
  if (gateDoc) {
    appskill10 = { scenario_id: 'APPSKILL-10', status: 'not_run', observed: gateDoc, evidence: [] }
  } else if (!inputs.verify?.doc_override) {
    appskill10 = { scenario_id: 'APPSKILL-10', status: 'not_run', observed: 'verify 没有产出文档覆盖判定', evidence: ['verify/result.json'] }
  } else {
    const doc = inputs.verify.doc_override
    appskill10 = {
      scenario_id: 'APPSKILL-10',
      status: doc.passed ? 'passed' : 'failed',
      observed: doc.observed,
      evidence: ['verify/result.json', 'restore/result.json'],
    }
  }

  // ---- APPNAME-07：升级前的应用（本机固定 / 空间保存 / 会话卡片）升级后照常打开
  let appname07: UpgradeConclusion
  const gate07 = gate('APPNAME-07')
  if (gate07) {
    appname07 = { scenario_id: 'APPNAME-07', status: 'not_run', observed: gate07, evidence: [] }
  } else {
    const verify = inputs.verify!
    const parts: Array<{ name: string; passed: boolean | undefined; observed: string }> = [
      { name: 'home_my_apps', passed: verify.home_my_apps?.passed, observed: verify.home_my_apps?.observed ?? '（缺）' },
      { name: 'local_app_open', passed: verify.local_app_open?.passed, observed: verify.local_app_open ? `应用目标${verify.local_app_open.target_seen ? '在' : '缺'}${verify.local_app_open.code ? `（${verify.local_app_open.code}）` : ''}` : '（缺）' },
      { name: 'session_cards', passed: verify.session_cards?.passed, observed: verify.session_cards?.observed ?? '（缺）' },
      { name: 'pane_open', passed: verify.pane_open?.passed, observed: verify.pane_open?.observed ?? '（缺）' },
      { name: 'prompts', passed: verify.prompts?.passed, observed: verify.prompts?.observed ?? '（缺）' },
    ]
    const missing = parts.filter((p) => p.passed === undefined).map((p) => p.name)
    const failed = parts.filter((p) => p.passed === false)
    const evidence = ['verify/result.json', 'switch/result.json']
    if (missing.length > 0) {
      const judgedSoFar = parts.filter((p) => p.passed !== undefined).map((p) => `${p.name}=${p.passed ? '过' : '不过'}`).join('、') || '无'
      appname07 = { scenario_id: 'APPNAME-07', status: 'not_run', observed: `证据缺项：${missing.join('、')}；已取证部分：${judgedSoFar}`, evidence }
    } else if (failed.length > 0) {
      appname07 = { scenario_id: 'APPNAME-07', status: 'failed', observed: failed.map((p) => `${p.name}：${p.observed}`).join('；'), evidence }
    } else {
      appname07 = { scenario_id: 'APPNAME-07', status: 'passed', observed: parts.map((p) => `${p.name}：${p.observed}`).join('；'), evidence }
    }
  }

  return { 'APPNAME-07': appname07, 'APPSKILL-10': appskill10 }
}

/** conclude-upgrade 的完整输出（结论 + 升级侧事实单列）。 */
export interface UpgradeConclusionsOutput {
  schema_version: 1
  source_card: 'POO-339'
  generated_at: string
  conclusions: Record<'APPNAME-07' | 'APPSKILL-10', UpgradeConclusion>
  /** 「升级后是否还需要重新登录」这类事实单列，不混进通过判定。 */
  upgrade_side_facts: {
    landed_on_after_upgrade: string | null
    relogin_required: boolean | null
    relogin_ok: boolean | null
    quit_ok: boolean | null
    notes: string[]
  }
}

export function buildConclusionsOutput(
  inputs: UpgradeConcludeInputs,
  nowIso: string,
): UpgradeConclusionsOutput {
  const conclusions = judgeUpgradeConclusions(inputs)
  const notes: string[] = []
  const reloginRequired = inputs.switch?.relogin_required ?? null
  if (reloginRequired === true) notes.push('升级后登录态丢失，需要重新登录（switch 阶段已记录并用仓库登录脚本重登）。')
  if (reloginRequired === false) notes.push('升级后登录态保留，未重新登录。')
  if (inputs.verify?.docs_sync) {
    notes.push(`用户目录文档 ${inputs.verify.docs_sync.user_docs_total} 个里 ${inputs.verify.docs_sync.matched_new_build} 个与新构建自带文档一致。`)
  }
  return {
    schema_version: 1,
    source_card: 'POO-339',
    generated_at: nowIso,
    conclusions,
    upgrade_side_facts: {
      landed_on_after_upgrade: inputs.switch?.landed_on ?? null,
      relogin_required: reloginRequired,
      relogin_ok: inputs.switch?.login_ok ?? null,
      quit_ok: inputs.quit?.ok ?? null,
      notes,
    },
  }
}

// ------------------------------------------------------------------ IO：路径、守卫、备份还原

export function upgradeInfo(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/** 实例目录（与 launch.ts 同一条推导：--instance-root 指定时为 <root>/instance-<N>）。 */
export function upgradeInstanceDir(instance: number, instanceRoot: string): string {
  return resolve(instanceRoot.trim(), `instance-${instance}`)
}

/** 工作副本里 run/launch-wrapper.cjs 的标记路径。 */
export function upgradeMarker(instanceDir: string): string {
  return join(instanceDir, 'run', 'launch-wrapper.cjs')
}

/** 端口预检：被占用就抛错（什么都不动）。 */
export function assertPortFree(port: number): void {
  const probe = spawnSync('nc', ['-z', '127.0.0.1', String(port)], { encoding: 'utf8', timeout: 3000 })
  if (probe.status === 0) {
    throw new LiveAdminError('DEBUG_PORT_IN_USE', `端口 127.0.0.1:${port} 已被占用（switch 在动任何东西之前失败）`, 1, '换 --new-port。')
  }
}

/**
 * 工作副本上不许有活着的客户端（只查不杀；有就报错让调用方停下）。
 * 用 launch.ts 的 processesWithMarker 查本实例标记；搜索工具进程（命令行恰好含标记
 * 路径的 grep 类）会误命中，这里只排除 ZCode 自身的进程，其余照报错停下。
 */
export function assertNoLiveClient(instanceDir: string): { pid: number; command: string }[] {
  const marker = upgradeMarker(instanceDir)
  const rows = processesWithMarker(marker).filter((row) => !row.command.includes('/Applications/ZCode.app'))
  if (rows.length > 0) {
    throw new LiveAdminError(
      'INSTANCE_RUNNING',
      `工作副本上还有活着的客户端形态进程（${rows.map((row) => `pid ${row.pid}`).join('、')}）；本框架不杀进程，请先走 quit 子命令`,
      1,
      `bun apps-refactor-upgrade.ts quit --instance-root ${instanceDir}`,
    )
  }
  return rows
}

export function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export function fingerprintFile(file: string): DocsFingerprint {
  return docsFingerprint(readFileSync(file, 'utf8'))
}

export function countFilesRecursively(root: string): number {
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch { return 0 }
  let count = 0
  for (const entry of entries) {
    if (entry.isDirectory()) count += countFilesRecursively(join(root, entry.name))
    else count += 1
  }
  return count
}

export interface RestoreResult {
  working_dir: string
  backup_dir: string
  restored: true
  working_files: number
  backup_files: number
  baseline_fingerprint: DocsFingerprint
  backup_fingerprint: DocsFingerprint
  fingerprints_match: boolean
}

/**
 * 把工作副本还原成备份的内容（先确认没有活着的客户端；备份只读）。
 * 返回还原后的文件数与旧版文档指纹（升级前基线证据）。
 */
export function restoreWorkingCopy(backupDir: string, workingDir: string): RestoreResult {
  const backup = resolve(backupDir)
  const working = resolve(workingDir)
  if (backup === working) {
    throw new LiveAdminError('RESTORE_GUARD', `备份与工作副本是同一个目录：${backup}`, 2)
  }
  if (!existsSync(backup) || !statSync(backup).isDirectory()) {
    throw new LiveAdminError('BACKUP_MISSING', `备份目录不存在或不是目录：${backup}`, 1)
  }
  if (backup === working || backup.startsWith(working.endsWith('/') ? working : `${working}/`)) {
    throw new LiveAdminError('RESTORE_GUARD', `备份目录落在工作副本之内，拒绝删除式还原：${working} ⊃ ${backup}`, 2)
  }
  assertNoLiveClient(working)
  rmSync(working, { recursive: true, force: true })
  const copy = spawnSync('cp', ['-a', backup, working], { encoding: 'utf8', timeout: 120_000 })
  if (copy.status !== 0) {
    throw new LiveAdminError('RESTORE_FAILED', `cp -a 失败：${redactSecrets((copy.stderr ?? '').trim()).slice(0, 200)}`, 1)
  }
  const backupFingerprint = fingerprintFile(join(backup, 'config', 'docs', 'genui.md'))
  const baselineFingerprint = fingerprintFile(join(working, 'config', 'docs', 'genui.md'))
  return {
    working_dir: working,
    backup_dir: backup,
    restored: true,
    working_files: countFilesRecursively(working),
    backup_files: countFilesRecursively(backup),
    baseline_fingerprint: baselineFingerprint,
    backup_fingerprint: backupFingerprint,
    fingerprints_match: baselineFingerprint.sha256 === backupFingerprint.sha256,
  }
}

// ------------------------------------------------------------------ IO：换构建并原地拉起（保留升级前用户数据）

export interface WrapperConfig {
  wrapper_self: string
  main_bundle: string
  main_sha256: string
  user_data_dir: string
  logs_dir: string
  registrations_file: string
  diag_file: string
  dialog_answer_file: string
  dialog_calls_file: string
}

/** 组新包装配置（纯函数，单测覆盖）：键与新版实例一致，后几项都指回工作副本原位置。 */
export function buildWrapperConfig(instanceDir: string, mainBundle: string, mainBundleSha256: string): WrapperConfig {
  const runDir = join(instanceDir, 'run')
  return {
    wrapper_self: join(runDir, 'launch-wrapper.cjs'),
    main_bundle: mainBundle,
    main_sha256: mainBundleSha256,
    user_data_dir: join(instanceDir, 'user-data'),
    logs_dir: join(instanceDir, 'logs'),
    registrations_file: join(runDir, 'protocol-registrations-blocked.json'),
    diag_file: join(runDir, 'wrapper-diag.json'),
    dialog_answer_file: join(runDir, 'open-dialog-answer.json'),
    dialog_calls_file: join(runDir, 'open-dialog-calls.jsonl'),
  }
}

/** 安装新版包装入口与配置（都 0600）。绝不碰 config / credentials / home / user-data。 */
export function installWrapper(instanceDir: string, templatePath: string, config: WrapperConfig): void {
  const template = readFileSync(templatePath, 'utf8')
  writeFileSync(config.wrapper_self, template, { mode: 0o600 })
  writeFileSync(join(instanceDir, 'run', 'wrapper-config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
}

export interface SpawnUpgradedResult {
  spawned_pid: number
  main_pid: number
  debug_port: number
  cdp_ws_url: string
  log_path: string
  stderr_tail: string
}

export interface SpawnUpgradedOptions {
  instanceDir: string
  instance: number
  newBuildRoot: string
  port: number
  timeoutMs?: number
}

/**
 * 用新构建的 Electron 原地拉起工作副本（保留目录；等 DevTools 行并确认端口是本进程占的）。
 * 失败时只对本函数记下的 pid 收拾（SIGTERM），绝不按名字杀。
 */
export async function spawnUpgradedClient(options: SpawnUpgradedOptions): Promise<SpawnUpgradedResult> {
  const { instanceDir, instance, newBuildRoot, port } = options
  const timeoutMs = options.timeoutMs ?? 90_000
  const wrapperPath = upgradeMarker(instanceDir)
  const electronBin = join(newBuildRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  if (!existsSync(electronBin)) {
    throw new LiveAdminError('ELECTRON_MISSING', `新构建没有 Electron 可执行文件：${electronBin}`, 1)
  }
  const logPath = join(instanceDir, 'run', 'client-stderr-upgrade.log')
  const offset = existsSync(logPath) ? statSync(logPath).size : 0
  const env = buildChildEnv(process.env as Record<string, string | undefined>, instanceDir, instance)
  const fd = openSync(logPath, 'a', 0o600)
  const child = spawn(electronBin, [`--remote-debugging-port=${port}`, wrapperPath], {
    cwd: newBuildRoot,
    env,
    stdio: ['ignore', fd, fd],
    detached: true,
  })
  child.unref()
  closeSync(fd)
  const spawnedPid = child.pid ?? 0
  if (!spawnedPid) {
    throw new LiveAdminError('SPAWN_FAILED', '新构建客户端进程没有起来', 1)
  }
  upgradeInfo(`已拉起 pid=${spawnedPid}（Electron ${basename(electronBin)}，端口 ${port}），等 DevTools 行…`)

  try {
    const deadline = Date.now() + timeoutMs
    let wsUrl = ''
    let observedPort: number | null = null
    while (Date.now() < deadline) {
      // 进程必须还活着，且命令行带着本实例的标记路径（确认是刚拉起的这个）。
      const line = commandLineOf(spawnedPid)
      if (!line.includes(wrapperPath)) {
        throw new LiveAdminError('CLIENT_EXITED_EARLY', `新构建客户端在启动期间退出（pid ${spawnedPid}）`, 1, undefined, stderrTailOf(logPath))
      }
      try {
        const text = readFileSync(logPath)
        const portSeen = extractDevToolsPortFromLog(text, offset)
        if (portSeen === port) {
          const candidate = await fetchBrowserWsUrl(port, 2000).catch(() => null)
          if (candidate) {
            wsUrl = candidate
            observedPort = portSeen
            break
          }
        }
      } catch { /* 日志还没落盘 */ }
      await sleep(400)
    }
    if (!wsUrl || observedPort !== port) {
      throw new LiveAdminError('DEBUG_PORT_TIMEOUT', `${timeoutMs}ms 内没有等到位 DevTools listening on ws://127.0.0.1:${port}/（观测端口 ${observedPort ?? '无'}）`, 1, undefined, stderrTailOf(logPath))
    }
    // 端口占位确认：带标记路径的 Electron 主进程清单里必须包含刚拉起的 pid。
    const mains = processesWithMarker(wrapperPath).filter((row) => /MacOS\/Electron(\s|$)/.test(row.command))
    if (!mains.some((row) => row.pid === spawnedPid)) {
      throw new LiveAdminError('PORT_OWNER_MISMATCH', `端口 ${port} 起来了，但带本实例标记的 Electron 主进程里没有刚拉起的 pid ${spawnedPid}`, 1, undefined, stderrTailOf(logPath))
    }
    return { spawned_pid: spawnedPid, main_pid: spawnedPid, debug_port: port, cdp_ws_url: wsUrl, log_path: logPath, stderr_tail: stderrTailOf(logPath) ?? '' }
  } catch (error) {
    // 清理自己拉起的进程（只按记下的 pid）。
    try { process.kill(spawnedPid, 'SIGTERM') } catch { /* 已退出 */ }
    await sleep(1500)
    throw error
  }
}

/** 从这次拉起之后的日志偏移里取 DevTools 端口（launch.ts extractDevToolsPort 的同款正则）。 */
export function extractDevToolsPortFromLog(log: Buffer, startOffset: number): number | null {
  const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(log.subarray(startOffset).toString('utf8'))
  return match ? Number.parseInt(match[1] ?? '', 10) || null : null
}

/** 客户端标准错误末若干行（已脱敏；读不到返回 undefined）。 */
export function stderrTailOf(logPath: string, lines = 20): string | undefined {
  try {
    const text = readFileSync(logPath, 'utf8')
    return redactSecrets(text.split('\n').slice(-lines).join('\n'))
  } catch { return undefined }
}

/** 更新 session.json 的 pid / debug_port / cdp_ws_url（其余字段保留，0600）。 */
export function updateSessionPointer(instanceDir: string, patch: { pid: number; debug_port: number; cdp_ws_url: string }): SessionInfo {
  const sessionFile = join(instanceDir, 'session.json')
  const previous = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
  if (!previous.marker || previous.marker !== upgradeMarker(instanceDir)) {
    throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
  }
  const next: SessionInfo = { ...previous, pid: patch.pid, debug_port: patch.debug_port, cdp_ws_url: patch.cdp_ws_url }
  writeFileSync(sessionFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return next
}

export interface LandingScreen {
  landed_on: 'home' | 'login' | 'other'
  login_step: boolean
  home_title: boolean
  space_select: boolean
  /** 「登录状态已失效」对话框（登录态丢了但不是登录页的形态，2026-12-12 实测）。 */
  relogin_dialog: boolean
}

/** 客户端落在登录页还是首页（登录态是否熬过升级，这里只观测）。 */
export async function detectLandingScreen(main: CdpSession): Promise<LandingScreen> {
  const expression = `(() => {
    const body = document.body ? (document.body.innerText || '') : ''
    return {
      login_step: Boolean(document.querySelector(${JSON.stringify(UPGRADE_SELECTORS.loginStep)})),
      home_title: Boolean(document.querySelector(${JSON.stringify(UPGRADE_SELECTORS.homeAppsTitle)})),
      space_select: Boolean(document.querySelector(${JSON.stringify(UPGRADE_SELECTORS.spaceSelectScreen)})),
      relogin_dialog: body.includes('登录状态已失效'),
    }
  })()`
  let last: LandingScreen = { landed_on: 'other', login_step: false, home_title: false, space_select: false, relogin_dialog: false }
  for (let attempt = 0; attempt < 10; attempt++) {
    last = await evaluate<LandingScreen>(main, expression).catch(() => last)
    if (last.login_step || last.home_title || last.space_select || last.relogin_dialog) break
    await sleep(1500)
  }
  const loginLost = last.login_step || last.relogin_dialog
  const landedOn = loginLost ? 'login' : (last.home_title || last.space_select) ? 'home' : 'other'
  return { ...last, landed_on: landedOn as LandingScreen['landed_on'] }
}

/** 有「重新登录」按钮（登录失效对话框的主按钮）就真实点击，等登录卡片出现。 */
export async function clickReloginButtonIfPresent(main: CdpSession, timeoutMs = 20_000): Promise<boolean> {
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    for (const b of document.querySelectorAll('button')) {
      if (!/重新登录|重新登入/.test(text(b))) continue
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)))
      if (covered) continue
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    }
    return null
  })()`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const rect = await evaluate<{ x: number; y: number } | null>(main, finder).catch(() => null)
    if (rect) {
      await clickAt(main, rect.x, rect.y)
      // 等登录卡片出现（login.ts 接手的前提）。
      const stepDeadline = Date.now() + 30_000
      while (Date.now() < stepDeadline) {
        const ready = await evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(UPGRADE_SELECTORS.loginStep)}))`).catch(() => false)
        if (ready) return true
        await sleep(500)
      }
      return false
    }
    if (Date.now() >= deadline) return false
    await sleep(500)
  }
}

// ------------------------------------------------------------------ IO：页面读数（首页我的应用、提示快照、会话导航）

/**
 * 回首页（升级阶段的健壮版）：会话/项目页签是 frameless、没有顶栏首页页签，
 * 角落「返回首页」按钮（project-home-button）是兜底；重登后客户端恢复旧会话视图时
 * 就靠它（2026-12-12 实测）。已在首页（目录标题 + 我的应用分区都在）直接返回。
 */
export async function openHomeRobust(main: CdpSession, timeoutMs = 45_000): Promise<{ via: 'already' | 'topbar' | 'corner' }> {
  const homeReadyExpr = `Boolean(document.querySelector('[data-testid="home-directory-title"]')) && Boolean(document.querySelector('[data-testid="home-my-apps"]'))`
  const tryClick = async (selector: string): Promise<void> => {
    const rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(main, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return null; const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el))); if (covered) return null; return { x: r.x + r.width / 2, y: r.y + r.height / 2, covered: false } })()`).catch(() => null)
    if (rect) await clickAt(main, rect.x, rect.y)
  }
  if (await evaluate<boolean>(main, homeReadyExpr).catch(() => false)) return { via: 'already' }
  const deadline = Date.now() + timeoutMs
  let via: 'topbar' | 'corner' = 'topbar'
  while (Date.now() < deadline) {
    const corner = await evaluate<boolean>(main, `Boolean(document.querySelector('[data-testid="project-home-button"]'))`).catch(() => false)
    if (corner) {
      via = 'corner'
      await tryClick('[data-testid="project-home-button"]')
    } else {
      await tryClick('[data-testid="topbar-home-tab"]')
    }
    await sleep(1200)
    if (await evaluate<boolean>(main, homeReadyExpr).catch(() => false)) return { via }
  }
  throw new CdpError(`回首页超时（${timeoutMs}ms；顶栏首页与角落返回首页都不可点）`)
}

/** 首页「我的应用」分区的明细读数（本机项 testid、空间徽标、卡片标题、计数徽标）。 */
export async function readHomeMyAppsDetail(main: CdpSession): Promise<HomeMyAppsReading> {
  return evaluate<HomeMyAppsReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const section = document.querySelector('[data-testid="home-my-apps"]')
    const countBadge = document.querySelector('[data-testid="home-my-apps-count"]')
    const localEntries = Array.from(document.querySelectorAll('[data-testid^="home-myapp-local-"]'))
    const openButtons = Array.from(document.querySelectorAll('[data-testid^="home-myapp-local-open-"]'))
    const savedBadges = Array.from(document.querySelectorAll('[data-testid^="home-myapp-badge-saved-"]'))
    const cards = Array.from(document.querySelectorAll('[data-testid="home-myapp-card"]')).map((card) => ({
      identity: String(card.getAttribute('data-identity-key') || ''),
      title: text(card).slice(0, 80),
      badge_testids: Array.from(card.querySelectorAll('[data-testid^="home-myapp-badge-saved-"]')).map((el) => el.getAttribute('data-testid') || ''),
      has_local_marker: Boolean(card.querySelector('[data-testid^="home-myapp-local-"]')),
    }))
    return {
      section_present: Boolean(section),
      count_badge: countBadge ? text(countBadge) : null,
      local_entry_testids: localEntries.map((el) => el.getAttribute('data-testid') || ''),
      local_open_testids: openButtons.map((el) => el.getAttribute('data-testid') || ''),
      cards,
      saved_badge_testids: savedBadges.map((el) => el.getAttribute('data-testid') || ''),
      section_text: section ? text(section).slice(0, 800) : '',
    }
  })()`)
}

/** 提示快照：迁移提示、alert/alertdialog、toast、「画布」（按界面文字/历史会话原文分类）。 */
export async function readPromptSnapshot(main: CdpSession, stage: string): Promise<PromptReading> {
  return evaluate<PromptReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const classifyWord = (word, limit) => {
      const out = []
      if (!document.body) return out
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const value = node.textContent || ''
        let index = value.indexOf(word)
        while (index >= 0) {
          const el = node.parentElement
          let where = 'ui'
          if (el) {
            // 会话内容：用户气泡容器（group/msg）、助手的富文本块（data-ca-block-type）
            // 与助手 markdown 正文容器（markdown-content）（2026-12-12 实测的祖先链）。
            // 隐藏页签（如切走的会话）里的一切都不构成当前可见界面。
            const visible = typeof el.checkVisibility === 'function' ? el.checkVisibility() : Boolean(el.offsetParent || el.getClientRects().length)
            const inThread = Boolean(el.closest('[class*="group/msg"], [data-ca-block-type], .markdown-content'))
            where = !visible ? 'hidden' : inThread ? 'thread' : 'ui'
          }
          out.push({ where, context: value.slice(Math.max(0, index - 20), index + word.length + 22).replace(/\\s+/g, ' ') })
          if (out.length >= limit) return out
          index = value.indexOf(word, index + word.length)
        }
      }
      return out
    }
    return {
      stage: ${JSON.stringify(stage)},
      migration_matches: classifyWord('迁移', 5),
      alert_texts: Array.from(document.querySelectorAll('[role="alert"], [role="alertdialog"]')).map((el) => text(el).slice(0, 120)).filter((t) => t.length > 0).slice(0, 5),
      toast_texts: Array.from(document.querySelectorAll('[data-sonner-toast]')).map((el) => text(el).slice(0, 120)).filter((t) => t.length > 0).slice(0, 5),
      canvas_matches: classifyWord('画布', 8),
    }
  })()`)
}

/** CDP 目标清单里找指定应用的画布目标（URL 含 ?poloCard=<appId>-canvas-）。 */
export async function findCanvasTarget(cdp: CdpClient, appId: string): Promise<CdpTargetInfo | null> {
  const needle = `/genui-apps/${appId}/index.html?poloCard=${appId}-canvas-`
  const targets = await listTargets(cdp)
  return targets.find((t) => (t.type === 'webview' || t.type === 'page' || t.type === 'iframe') && t.url.includes(needle)) ?? null
}

/**
 * 进项目并打开指定会话（升级场景：会话是升级前留下的 261212-apt-leaf）。
 * 先走 enterProject（项目里唯一会话时直接落在它上面）；route 里没有目标会话 id 时，
 * 再在页面里找会话标题文字点进去。
 */
export async function openProjectSession(
  main: CdpSession,
  projectId: string,
  sessionId: string,
  sessionTitle: string,
  timeoutMs = 60_000,
): Promise<{ route_hit: boolean; clicked_title: boolean; href_tail: string }> {
  await enterProject(main, projectId, timeoutMs)
  const hrefNow = (): Promise<string> =>
    evaluate<string>(main, 'decodeURIComponent((location.href.split("route=")[1] || ""))').catch(() => '')
  let href = await hrefNow()
  let routeHit = href.includes(sessionId)
  let clickedTitle = false
  if (!routeHit) {
    const finder = `(() => {
      const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      const wanted = ${JSON.stringify(sessionTitle)}
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], a, [role="option"], [role="menuitem"]'))
      for (const el of nodes) {
        if (text(el) !== wanted) continue
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)))
        if (covered) continue
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      }
      return null
    })()`
    const rect = await evaluate<{ x: number; y: number } | null>(main, finder)
    if (rect) {
      await clickAt(main, rect.x, rect.y)
      clickedTitle = true
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        href = await hrefNow()
        routeHit = href.includes(sessionId)
        if (routeHit) break
        await sleep(600)
      }
    }
  }
  return { route_hit: routeHit, clicked_title: clickedTitle, href_tail: href.slice(-140) }
}

/**
 * 点指定应用卡片上的「在右侧打开」（新界面文案；旧「在画布中打开」也能命中 LABELS.open）。
 * 关键约束：只认「只包含本应用一个 genui 应用」的最小卡片容器里的按钮——从 webview 往上
 * 走，容器一旦包含别的应用的卡片就停，避免点到公共祖先下别的卡片的同名按钮
 * （2026-12-12 实测：宽容器会把第一张卡片的按钮当成本张的）。
 */
export async function clickPaneOpenOnCard(main: CdpSession, appId: string): Promise<{ clicked: boolean; label: string }> {
  // 先把本应用的卡片（webview 或占位条）滚进视口——卡片常在折叠线以下，按钮中心
  // 出了视口时 elementFromPoint 返回 null，找按钮的遮挡判定会全部落空。
  await evaluate(main, `(() => {
    const needle = ${JSON.stringify(`/genui-apps/${appId}/index.html`)}
    let target = null
    for (const w of document.querySelectorAll('webview')) {
      if ((w.getAttribute('src') || '').includes(needle)) { target = w; break }
    }
    if (!target) target = document.querySelector('[data-genui-canvas-placeholder="' + ${JSON.stringify(appId)} + '"]')
    if (target && target.scrollIntoView) target.scrollIntoView({ block: 'center' })
    return true
  })()`)
  await sleep(700)
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const labelRe = new RegExp(${JSON.stringify(LABELS.open.source)})
    const appIdsIn = (el) => {
      const ids = new Set()
      for (const w of el.querySelectorAll('webview')) {
        const m = (w.getAttribute('src') || '').match(/\\/genui-apps\\/([^/?#]+)\\/index\\.html/)
        if (m) ids.add(m[1])
      }
      for (const ph of el.querySelectorAll('[data-genui-canvas-placeholder]')) ids.add(String(ph.getAttribute('data-genui-canvas-placeholder') || ''))
      return ids
    }
    let best = null
    const consider = (el, depth) => {
      for (const b of el.querySelectorAll('button')) {
        if (!labelRe.test(text(b))) continue
        const r = b.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)))
        if (covered) continue
        if (!best || depth < best.depth) best = { x: r.x + r.width / 2, y: r.y + r.height / 2, label: text(b).slice(0, 40), depth }
        return
      }
    }
    for (const w of document.querySelectorAll('webview')) {
      const src = w.getAttribute('src') || ''
      if (!src.includes(${JSON.stringify(`/genui-apps/${appId}/index.html`)})) continue
      let el = w.parentElement
      let depth = 1
      while (el && depth <= 10) {
        const ids = appIdsIn(el)
        if (ids.size > 1) break // 公共祖先：里面还有别的应用的卡片，按钮不归本卡
        if (ids.has(${JSON.stringify(appId)})) consider(el, depth)
        el = el.parentElement
        depth++
      }
    }
    return best
  })()`
  const rect = await evaluate<{ x: number; y: number; label: string } | null>(main, finder)
  if (!rect) return { clicked: false, label: '' }
  await clickAt(main, rect.x, rect.y)
  return { clicked: true, label: rect.label }
}

// ------------------------------------------------------------------ IO：干净退出

export interface QuitResult {
  ok: true
  quit_via: 'menuQuit'
  pid: number
  elapsed_seconds: number
  marker_rows_after: number
}

/**
 * 经 CDP menuQuit 让工作副本上的客户端干净退出并等进程消失。
 * 不删除任何东西；等不到就报错（不按名字杀）。
 */
export async function quitViaCdp(repoRoot: string, instance: number, instanceRoot: string, timeoutMs = 30_000): Promise<QuitResult> {
  const pointer: SessionPointer = readSessionPointer(repoRoot, instance, instanceRoot)
  const { session } = pointer
  const started = Date.now()
  const wsUrl = await fetchBrowserWsUrl(session.debug_port, 10_000)
  const cdp = await CdpClient.connect(wsUrl)
  let main: CdpSession
  try {
    main = await attachMainWindow(cdp, 30_000)
  } catch (error) {
    cdp.close()
    throw error
  }
  try {
    await evaluate(main, '(() => { window.electronAPI.menuQuit(); return true })()')
  } finally {
    cdp.close()
  }
  const marker = session.marker
  let rowsAfter = 1
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const rows = processesWithMarker(marker).filter((row) => !row.command.includes('/Applications/ZCode.app'))
    rowsAfter = rows.length
    if (rows.length === 0) break
    if (Date.now() >= deadline) {
      throw new CdpError(`quit：客户端 ${timeoutMs}ms 内没有退出（pid=${session.pid}，残留 ${rowsAfter} 行）；不按名字杀，请人工核查`)
    }
    await sleep(500)
  }
  return {
    ok: true,
    quit_via: 'menuQuit',
    pid: session.pid,
    elapsed_seconds: Math.round((Date.now() - started) / 1000),
    marker_rows_after: rowsAfter,
  }
}
