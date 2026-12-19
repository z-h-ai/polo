// POO-339 首页「我的应用 / 空间」验收阶段 — 本阶段专用助手库。
// 只服务 apps-refactor-space.ts 的五个子命令（setup / home / personal / member /
// conclude-space）：首页分区读数、本机项打开与移除、空间行发布/撤回、空间切换、
// 全部空间应用入口、保存失败文案取证、成员可见性判定，以及 conclude 的纯函数判定。
//
// 只引用 ../cdp.ts、../launch.ts 与本目录 apps-refactor-lib.ts（全部只读使用，
// 不改它们）；不改任何产品代码。旧 lib 没有导出的助手（首页行读数、确认对话框、
// sonner 提示、空间切换、主窗口前置）在这里自写，不复制旧文件。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；文件一律 0600；
// 证据目录必须在工作树之外。

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CdpClient,
  CdpError,
  clickAt,
  clickSelector,
  evaluate,
  listTargets,
  redactSecrets,
  screenshot,
  sleep,
  waitFor,
  type CdpSession,
} from '../cdp.ts'
import { LiveAdminError, type SessionInfo } from '../launch.ts'
import {
  CONCLUSION_STATUSES,
  attachAppTarget,
  connectMain,
  enterProject,
  findSessionFiles,
  info,
  readSessionPointer,
  screenshotTo,
  type SessionPointer,
} from './apps-refactor-lib.ts'

// ------------------------------------------------------------------ 常量与文案

/**
 * 本阶段的界面文案事实（源码：packages/shared/src/i18n/locales/zh-Hans.json 与
 * packages/ui/src/components/chat/GenUiAppCard.tsx；真实界面已探针核对）。
 */
export const SPACE_LABELS = {
  /** 首页目录分区标题（home-apps-title）。 */
  directoryTitle: '空间应用',
  /** 「我的应用」分区标题。 */
  myAppsTitle: '我的应用',
  /** 企业空间副标题。 */
  subtitleEnterprise: '你在对话里做出来的应用，发布后空间成员可见。',
  /** 个人空间副标题。 */
  subtitlePersonal: '你在对话里做出来的应用。',
  /** 本机项标记。 */
  badgeLocal: '仅本机',
  /** 空间保存行标记。 */
  badgeSaved: '已保存到空间',
  badgePublished: '已发布',
  badgeUnpublished: '未发布',
  /** 本机项操作。 */
  localRemove: '移除',
  localOpen: '打开',
  /** 空间保存行操作（企业空间）。 */
  publish: '发布到本空间',
  publishConfirmAction: '发布',
  withdraw: '撤回发布',
  delete: '删除',
  open: '打开',
  /** 全部空间应用入口与页面标题。 */
  allAppsEntry: '全部空间应用',
  /** 发布确认对话框标题前缀（发布「<名称>」？）。 */
  publishConfirmTitlePrefix: '发布「',
  /** 本机移除确认标题前缀（移除 <名称>？）。 */
  removeConfirmTitlePrefix: '移除 ',
  /** APPNAME-08：保存失败的新文案（GenUiAppCard 内联错误）。 */
  saveFailedNew: '保存应用失败。',
  saveErrorPackageNew: '无法将此应用打包保存。',
  saveErrorNoSpaceNew: '当前没有可保存的空间。',
  /** APPNAME-08：旧文案，出现即判 failed（改名没改干净）。 */
  saveFailedOld: ['固定失败', '保存到我的应用失败'] as const,
  /** APPNAME-03：首页与全部应用页可见文字里不允许出现的旧说法。 */
  forbiddenWords: ['画布', 'Apps'] as const,
} as const

/** 本阶段用到的 DOM 选择器（全部从源码或真实界面核实）。 */
export const SPACE_SELECTORS = {
  composer: '[contenteditable="true"]',
  send: 'button[type="submit"][aria-label="发送消息"]',
  homeTab: '[data-testid="topbar-home-tab"]',
  projectCard: (projectId: string) => `[data-testid="home-project-card"][data-product-space-id="${projectId}"]`,
  accountMenu: '[data-testid="topbar-account"]',
  spaceSwitcher: '[data-testid="product-space-switcher"]',
  spaceItem: '[data-testid="product-space-item"]',
  spaceCurrentLabel: '[data-testid="product-space-current-label"]',
  homeAppsTitle: '[data-testid="home-apps-title"]',
  // POO-430 Fix-B：目录健康态标记（默认视图 strip 分区 / 展开视图工具栏）。
  // loading/失败相位下相位面抑制默认视图，home-apps-title 缺席。
  homeAppsStrip: '[data-testid="home-apps-strip"]',
  homeDirectoryToolbar: '[data-testid="home-directory-toolbar"]',
  homeMyApps: '[data-testid="home-my-apps"]',
  homeMyAppsTitle: '[data-testid="home-my-apps-title"]',
  homeMyAppsCount: '[data-testid="home-my-apps-count"]',
  homeMyAppsLoading: '[data-testid="home-my-apps-loading"]',
  homeMyAppsError: '[data-testid="home-my-apps-error"]',
  homeMyAppsRetry: '[data-testid="home-my-apps-retry"]',
  homeMyAppCard: '[data-testid="home-myapp-card"]',
  directoryAppRow: '[data-testid="home-directory-app"]',
  allAppsView: '[data-testid="all-apps-view"]',
  allAppsBack: '[data-testid="all-apps-back"]',
  /** 全部应用页的 h1 没有 testid，用 aria-labelledby 指到的 id。 */
  allAppsHeading: '#all-apps-heading',
  confirmDialogAction: '[data-testid="confirm-dialog-action"]',
  confirmDialogTitle: '[data-testid="confirm-dialog"]',
  publishConfirmTitle: '[data-testid="home-myapp-publish-confirm-title"]',
  publishConfirmAction: '[data-testid="home-myapp-publish-confirm-action"]',
  deleteConfirmTitle: '[data-testid="home-myapp-delete-confirm-title"]',
  toast: '[data-sonner-toast]',
  /** 应用卡片按钮没有 testid，按文字找；卡片容器从 genui webview 向上找。 */
  sessionRow: '[data-testid="session-row"]',
} as const

/** 会话行（侧栏）的定位器：data-session-id 在行根，session-row 在行内按钮。 */
export const sessionRowSelector = (sessionId: string): string =>
  `[data-session-id="${sessionId}"] [data-testid="session-row"], [data-session-id="${sessionId}"][data-testid="session-row"]`

/**
 * 本机项 id → 首页行 testid（N1 的统一出口）。
 * state 里记录的是「本机项 id」（`gen-ui-app-<appId>`，产品 TabShell 的 app.id），而 DOM
 * testid 是 `home-myapp-local-<本机项id>`（HomePage）——两处拼写不一致曾让按 id 命中恒失败。
 * 所有「拿 id 找本机项行」的地方一律走这个函数。
 */
export const localItemTestId = (itemId: string): string => `home-myapp-local-${itemId}`
export const homeMyAppLocalButton = (itemId: string, action: 'open' | 'remove'): string =>
  `[data-testid="home-myapp-local-${action}-${itemId}"]`
export const homeMyAppRowButton = (appId: string, action: 'publish' | 'withdraw' | 'delete' | 'open'): string =>
  `[data-testid="home-myapp-${action}-${appId}"]`
export const homeMyAppBadge = (appId: string, saved = false): string =>
  saved ? `[data-testid="home-myapp-badge-saved-${appId}"]` : `[data-testid="home-myapp-badge-${appId}"]`

/**
 * 聊天区与主内容滚动区（2026-12-12 真实 DOM 实测）：
 * - 文档里第一个 `[data-radix-scroll-area-viewport]` 是左侧栏会话列表（内含
 *   `[data-testid="session-row"]`），把它当聊天区/主读数区是错的；
 * - 聊天消息区满足 `[data-focus-zone="chat"] [data-radix-scroll-area-viewport]`
 *   （祖先链 div[data-testid="main-content-panel"] > … > div[data-focus-zone="chat"] > …）；
 * - 设置页的滚动区在 `[data-global-settings-surface]` 里，不在 chat 焦点区下。
 * 读聊天区要求恰好 1 个可见匹配且不含 session-row 后代，否则按读数失败处理。
 */
export const CHAT_AREA_SELECTORS = {
  chatViewport: '[data-focus-zone="chat"] [data-radix-scroll-area-viewport]',
  sessionRow: '[data-testid="session-row"]',
  /** 主面板（首页/对话主内容）的滚动区：比「文档第一个 viewport」可靠。 */
  mainScrollViewport: '[data-testid="main-content-panel"] [data-radix-scroll-area-viewport]',
} as const

// ------------------------------------------------------------------ 纯函数：首页读数判定

/** 「我的应用」分区的一次完整读数（readMyAppsSection 的返回，纯数据）。 */
export interface MyAppsReading {
  present: boolean
  title: string | null
  subtitle: string | null
  count_badge: string | null
  loading: boolean
  error: boolean
  local_items: Array<{
    testid: string
    label: string
    badge_local: boolean
    buttons: Array<{ text: string; testid: string }>
  }>
  space_rows: Array<{
    identity_key: string | null
    name: string
    badge_saved: boolean
    publish_state: string | null
    buttons: Array<{ text: string; testid: string }>
  }>
}

/** 计数徽标不变式（APPNAME-02）：徽标数字 = 本机条数 + 空间条数。 */
export interface CountVerdict {
  passed: boolean
  expected: number
  actual: number | null
  observed: string
}

export function judgeCountBadge(countBadge: string | null, localCount: number, spaceCount: number): CountVerdict {
  const parsed = countBadge === null ? NaN : Number.parseInt(countBadge.trim(), 10)
  const actual = Number.isNaN(parsed) ? null : parsed
  const expected = localCount + spaceCount
  const passed = actual !== null && actual === expected
  return {
    passed,
    expected,
    actual,
    observed: `计数徽标=${countBadge ?? '(未读到)'}，本机=${localCount}，空间=${spaceCount}，和=${expected}`,
  }
}

/** 可见文字里的旧说法扫描（APPNAME-03）：返回带上下文的命中。 */
export function findForbiddenWordMatches(text: string, limit = 10): Array<{ word: string; context: string }> {
  const hits: Array<{ word: string; context: string }> = []
  const pattern = new RegExp(`${SPACE_LABELS.forbiddenWords.join('|')}`, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null && hits.length < limit) {
    hits.push({ word: match[0] ?? '', context: text.slice(Math.max(0, match.index - 20), match.index + 24).replace(/\s+/g, ' ') })
  }
  return hits
}

/** 副标题判定（APPNAME-06 一半）。 */
export function judgeSubtitle(spaceKind: 'enterprise' | 'personal', subtitle: string | null): { passed: boolean; expected: string; observed: string } {
  const expected = spaceKind === 'enterprise' ? SPACE_LABELS.subtitleEnterprise : SPACE_LABELS.subtitlePersonal
  return { passed: subtitle === expected, expected, observed: `副标题=${subtitle ?? '(未读到)'}` }
}

/** 发布入口判定（APPNAME-06）的三态结果：passed / failed / not_run（0 行无法验证）。 */
export interface PublishEntryVerdict {
  status: 'passed' | 'failed' | 'not_run'
  passed: boolean
  observed: string
}

/**
 * 空间保存行的发布入口判定（APPNAME-06）。收宽松形状（conclude 投影也用）。
 * 企业空间：行上有发布入口才算过（0 行 = 分区没读到内容，判 failed）。
 * 个人空间：行上必须没有发布入口；0 行不能当作「无发布入口」成立（vacuous 是错的）——
 * 个人空间常有 0 行（积分 402 等，setup 没跑成），此时记 not_run 并写明原因方向。
 */
export function judgePublishEntry(
  spaceKind: 'enterprise' | 'personal',
  rows: Array<{ buttons?: Array<{ testid?: string }> }>,
): PublishEntryVerdict {
  const withPublish = rows.filter((row) => (row.buttons ?? []).some((button) => (button.testid ?? '').startsWith('home-myapp-publish-')))
  if (spaceKind === 'enterprise') {
    if (rows.length === 0) {
      // N10：企业 0 行同样可能是分区没读到/加载失败——不再判 failed（无法把「没读到」
      // 和「产品把发布入口撤了」区分开时按证据不足 not_run；present/loading/error 的
      // 精细定性在 myAppsSectionReadOk）。
      return { status: 'not_run', passed: false, observed: '企业空间：空间保存行 0 行，发布入口无法验证（分区空/未读到）' }
    }
    const passed = withPublish.length > 0
    return { status: passed ? 'passed' : 'failed', passed, observed: `企业空间：空间保存行 ${rows.length} 行，带发布入口 ${withPublish.length} 行` }
  }
  if (rows.length === 0) {
    return {
      status: 'not_run',
      passed: false,
      observed: '个人空间：当前没有空间保存行（0 行），「无发布入口」无法验证（空态不当作成立；0 行常因个人空间 setup 被 402 等环境挡住）',
    }
  }
  const passed = withPublish.length === 0
  return { status: passed ? 'passed' : 'failed', passed, observed: `个人空间：空间保存行 ${rows.length} 行，带发布入口 ${withPublish.length} 行` }
}

/**
 * 「我的应用」分区这次读数可信吗（N10）：分区在（present）、不在加载态（loading）、
 * 没有错误态（error）三者都成立才算读到；任一不成立 → 场景判 not_run，不判 failed。
 */
export function myAppsSectionReadOk(
  reading: { my_apps?: { present?: boolean; loading?: boolean; error?: boolean } } | null | undefined,
): boolean {
  const myApps = reading?.my_apps
  if (!myApps) return false
  return myApps.present === true && myApps.loading !== true && myApps.error !== true
}

/** APPNAME-08 失败文案归类（纯函数）：新文案命中、旧文案命中、原文。 */
export interface SaveFailureVerdict {
  matched_new: string[]
  matched_old: string[]
  passed: boolean
}

export function classifySaveFailureText(text: string): SaveFailureVerdict {
  const matchedNew = [SPACE_LABELS.saveFailedNew, SPACE_LABELS.saveErrorPackageNew, SPACE_LABELS.saveErrorNoSpaceNew]
    .filter((candidate) => text.includes(candidate))
  const matchedOld = SPACE_LABELS.saveFailedOld.filter((candidate) => text.includes(candidate))
  return { matched_new: matchedNew, matched_old: [...matchedOld], passed: matchedNew.length > 0 && matchedOld.length === 0 }
}

/** 目录读数三态：passed / failed / not_run（读失败、基线缺失、名字缺失都不能当通过）。 */
export type DirectoryStepStatus = 'passed' | 'failed' | 'not_run'

/** 成员可见性一步判定（APPNAME-09，纯函数）：三态，读数与名字缺失记 not_run。 */
export interface MemberDirectoryVerdict {
  status: DirectoryStepStatus
  passed: boolean
  not_run: boolean
  observed: string
  code?: string
}

export interface MemberDirectoryBaseline {
  /** 动作之前目录里同名条目数（同名已发布的历史行会让「按名字找」失真，用差值对照）。 */
  unpublished_count: number
  local_count: number
  note?: string
}

/** 一步判定的读数上下文：目录读没读到、基线可不可用（缺失即 not_run，不再空态放过）。 */
export interface MemberDirectoryReadContext {
  /** 这一步的目录分区读数成功（分区标题在、evaluate 没抛）。 */
  read_ok: boolean
  /** 基线可用（发布前快照读到且稳定）。after_publish 也要求基线（差值对照）。 */
  baseline_ok: boolean
}

const directoryStep = (status: DirectoryStepStatus, observed: string, code?: string): MemberDirectoryVerdict => ({
  status,
  passed: status === 'passed',
  not_run: status === 'not_run',
  observed,
  code,
})

/**
 * 成员可见性一步判定（APPNAME-09，纯函数）。与旧版的三处差别：
 * - 目录读失败（read_ok=false）→ not_run（DIRECTORY_READ_FAILED），不再把空数组当「干净目录」；
 * - 基线缺失/不可用 → not_run（BASELINE_UNAVAILABLE），不再退化成「按名字在不在」；
 * - 应用名缺失（null/空）→ not_run（NAME_MISSING），不再空判通过——没定位到应用就不能断言泄漏与否。
 * 泄漏（超出基线）是产品性失败，判 failed，不被环境标记掩盖（掩盖发生在 conclude 组合层）。
 */
export function judgeMemberDirectoryStep(
  phase: 'before_publish' | 'after_publish',
  directoryNames: string[],
  unpublishedName: string | null,
  localName: string | null,
  ctx: MemberDirectoryReadContext,
  baseline?: MemberDirectoryBaseline,
): MemberDirectoryVerdict {
  const countOf = (name: string | null): number =>
    name === null || name === '' ? 0 : directoryNames.filter((row) => row === name).length
  if (!ctx.read_ok) {
    return directoryStep('not_run', `目录分区读数失败（标题没读到或 evaluate 抛错），目录行照录=[${directoryNames.join('、') || '空'}]`, 'DIRECTORY_READ_FAILED')
  }
  const nameMissing = (unpublishedName === null || unpublishedName === '') || (localName === null || localName === '')
  if (nameMissing) {
    return directoryStep('not_run', `应用名缺失（未发布「${unpublishedName ?? '?'}」，本机「${localName ?? '?'}」），泄漏断言无法成立；目录行=[${directoryNames.join('、') || '空'}]`, 'NAME_MISSING')
  }
  if (phase === 'before_publish') {
    if (!ctx.baseline_ok || !baseline) {
      return directoryStep('not_run', `发布前基线不可用（稳定读数没拿到），泄漏只能靠差值对照；目录行照录=[${directoryNames.join('、') || '空'}]`, 'BASELINE_UNAVAILABLE')
    }
    const leaked = countOf(unpublishedName) > baseline.unpublished_count
    const localLeaked = countOf(localName) > baseline.local_count
    return directoryStep(leaked || localLeaked ? 'failed' : 'passed', `发布前目录=[${directoryNames.join('、') || '空'}]；未发布「${unpublishedName}」${countOf(unpublishedName)} 行（基线 ${baseline.unpublished_count}，${leaked ? '多了（违规）' : '没多'}）；本机「${localName}」${countOf(localName)} 行（基线 ${baseline.local_count}，${localLeaked ? '多了（违规）' : '没多'}）${baseline.note ? `；${baseline.note}` : ''}`)
  }
  if (!ctx.baseline_ok || !baseline) {
    return directoryStep('not_run', `发布后对照缺基线（发布前稳定读数没拿到），「发布后可见」无法用差值判定；目录行照录=[${directoryNames.join('、') || '空'}]`, 'BASELINE_UNAVAILABLE')
  }
  const visible = countOf(unpublishedName) > baseline.unpublished_count
  // R8：发布后同时断言本机应用不在成员目录（发布前基线干净的前提下差值仍成立）。
  const localLeakedAfter = countOf(localName) > baseline.local_count
  const status = visible && !localLeakedAfter ? 'passed' : 'failed'
  const detail = `已发布「${unpublishedName}」${countOf(unpublishedName)} 行（基线 ${baseline.unpublished_count}，${visible ? '多了（发布生效）' : '没多（违规）'}）；本机「${localName}」${countOf(localName)} 行（基线 ${baseline.local_count}，${localLeakedAfter ? '多了（发布后本机应用泄漏，违规）' : '没多'}）`
  return directoryStep(status, `发布后目录=[${directoryNames.join('、') || '空'}]；${detail}`)
}

/**
 * 首页发布/撤回后的目录对照（APPNAME-05，纯函数）：基线差值判定，读失败/缺基线/缺名字记 not_run。
 * after_publish：同名行数超出基线 → 过（发布入目录）；after_withdraw：回到基线及以下 → 过（撤回出目录）。
 */
export interface DirectoryDeltaVerdict {
  status: DirectoryStepStatus
  passed: boolean
  observed: string
  code?: string
}

export function judgeDirectoryContainsByDelta(
  phase: 'after_publish' | 'after_withdraw',
  rows: string[],
  name: string | null,
  baselineCount: number | null,
  readOk: boolean,
): DirectoryDeltaVerdict {
  const delta = (verdict: DirectoryStepStatus, observed: string, code?: string): DirectoryDeltaVerdict =>
    ({ status: verdict, passed: verdict === 'passed', observed, code })
  if (!readOk) return delta('not_run', `目录分区读数失败（读不到标题/行），照录=[${rows.join('、') || '空'}]`, 'DIRECTORY_READ_FAILED')
  if (name === null || name === '') return delta('not_run', `应用名为空，目录对照无法进行；目录行=[${rows.join('、') || '空'}]`, 'NAME_MISSING')
  if (baselineCount === null || !Number.isFinite(baselineCount)) return delta('not_run', `发布前目录基线没拿到，「${name}」的增减无法对照；目录行=[${rows.join('、') || '空'}]`, 'BASELINE_UNAVAILABLE')
  const count = rows.filter((row) => row === name).length
  if (phase === 'after_publish') {
    const passed = count > baselineCount
    return delta(passed ? 'passed' : 'failed', `发布后目录=[${rows.join('、') || '空'}]；「${name}」${count} 行（基线 ${baselineCount}，${passed ? '多了（入目录）' : '没多（未入目录，违规）'}）`)
  }
  const passed = count <= baselineCount
  return delta(passed ? 'passed' : 'failed', `撤回后目录=[${rows.join('、') || '空'}]；「${name}」${count} 行（基线 ${baselineCount}，${passed ? '回到基线（出目录）' : '仍在目录（违规）'}${count < baselineCount ? '；比基线还少，如实记录' : ''}）`)
}

/** 成员阶段一次目录读数快照（cmdMember 实际产出的形状）。 */
export interface MemberPhaseReadSnapshot {
  rows: string[]
  read_ok: boolean
}

/**
 * 成员阶段两步判定的组装（N2 纯函数；cmdMember 接线用）。
 * 基线来自 **setup 在生成任何应用之前**记录的成员目录快照（state.directory_baseline，
 * 企业空间目录对所有成员共享）——不再拿发布前那次读数自己跟自己比（恒通过的漏检）。
 * - 基线缺失 → 两步都 not_run（BASELINE_UNAVAILABLE，写明缺的是 state.directory_baseline）；
 * - 唯一名前提被破坏（基线里已有同名行）→ not_run（BASELINE_PREMISE_BROKEN，写明行数）；
 * - before/after 各自交给 judgeMemberDirectoryStep（读失败/名字缺失/泄漏判定）。
 */
export interface MemberPhaseVerdictsInput {
  directory_baseline: string[] | null
  before: MemberPhaseReadSnapshot
  after: MemberPhaseReadSnapshot | null
  unpublished_name: string | null
  local_name: string | null
  space_label_ok: boolean
}

export interface MemberPhaseVerdicts {
  before: MemberDirectoryVerdict
  after: MemberDirectoryVerdict
}

export function judgeMemberPhaseVerdicts(input: MemberPhaseVerdictsInput): MemberPhaseVerdicts {
  const baselineNote = '基线来自 setup 生成应用之前的目录快照（state.directory_baseline，企业空间目录共享）'
  const premiseNoted = (extra: string): string => `${extra}；${baselineNote}`
  if (!input.directory_baseline) {
    const reason = premiseNoted('setup 没记录本轮开始前的成员目录基线（state.directory_baseline 缺失），泄漏断言无从对照')
    const notRun: MemberDirectoryVerdict = { status: 'not_run', passed: false, not_run: true, observed: reason, code: 'BASELINE_UNAVAILABLE' }
    return { before: notRun, after: { ...notRun } }
  }
  const baselineCount = (name: string | null): number =>
    name === null || name === '' ? 0 : input.directory_baseline!.filter((row) => row === name).length
  const unpublishedBaseline = baselineCount(input.unpublished_name)
  const localBaseline = baselineCount(input.local_name)
  if (unpublishedBaseline > 0 || localBaseline > 0) {
    // 唯一名前提被破坏（本轮「唯一」名在生成前就存在）：差值对照失真，如实 not_run。
    const reason = premiseNoted(`本轮应用名在基线目录里已存在（未发布「${input.unpublished_name ?? '?'}」${unpublishedBaseline} 行，本机「${input.local_name ?? '?'}」${localBaseline} 行）：唯一名前提被破坏，记 not_run`)
    const notRun: MemberDirectoryVerdict = { status: 'not_run', passed: false, not_run: true, observed: reason, code: 'BASELINE_PREMISE_BROKEN' }
    return { before: notRun, after: { ...notRun } }
  }
  const baseline: MemberDirectoryBaseline = {
    unpublished_count: unpublishedBaseline,
    local_count: localBaseline,
    note: baselineNote,
  }
  const labelGate = (verdict: MemberDirectoryVerdict): MemberDirectoryVerdict =>
    input.space_label_ok ? verdict : {
      status: 'not_run',
      passed: false,
      not_run: true,
      code: 'SPACE_LABEL_UNVERIFIED',
      observed: `成员当前空间标签不可证实，目录读数不作为判定证据；目录行照录=[${verdict.observed}]`,
    }
  const before = labelGate(judgeMemberDirectoryStep(
    'before_publish',
    input.before.rows,
    input.unpublished_name,
    input.local_name,
    { read_ok: input.before.read_ok, baseline_ok: true },
    baseline,
  ))
  const after = !input.after
    ? labelGate({ status: 'not_run', passed: false, not_run: true, code: 'AFTER_READ_MISSING', observed: '发布后目录没有读到（阶段中断或读数缺失）' })
    : labelGate(judgeMemberDirectoryStep(
        'after_publish',
        input.after.rows,
        input.unpublished_name,
        input.local_name,
        { read_ok: input.after.read_ok, baseline_ok: true },
        baseline,
      ))
  return { before, after }
}

/** 发布/撤回动作（publishSpaceApp/withdrawSpaceApp）返回的形状投影。 */
export interface SpaceRowActionReading {
  passed: boolean
  toast: string | null
  badge_after: string | null
}

/** 步骤的环境证据（接线侧收集：diag 窗口命中 + 步骤抛错文字）。 */
export interface SpaceRowStepEnv {
  diag_hits: DiagFailureHit[]
  step_error?: string | null
}

/** 组装后的发布/撤回步结果（result.json 里 publish/withdraw 字段的形状）。 */
export interface SpaceRowStepResult extends SpaceRowActionReading {
  delta_status?: DirectoryStepStatus
  delta_observed?: string
  /** delta 的 code 提到步级（N7b：not_run 的原因直接可读）。 */
  code?: string
  not_run?: boolean
  env_blocked?: boolean
  service_error?: boolean
  env_evidence?: string[]
  directory?: string[]
  directory_contains?: boolean
}

/**
 * 步骤抛错的分类（R4，纯函数）：传输类（CDP WebSocket/连接类）→ 环境受阻；等待超时类 →
 * 只有 diag 命中才算环境，否则按证据不足 not_run（不贴环境标签）；其余 → 产品性失败。
 */
export type StepErrorClass = 'transport' | 'timeout' | 'fatal'

export function classifyStepError(stepError: string): StepErrorClass {
  if (/CDP WebSocket|CDP 未连接|WebSocket 已关闭|连接失败|fetchBrowserWsUrl|ECONNREFUSED|socket hang up/i.test(stepError)) return 'transport'
  if (/timeout|timed?\s*out|超时/i.test(stepError)) return 'timeout'
  return 'fatal'
}

/**
 * 发布/撤回步的组装（N6/N7/R4/R7 纯函数；home 与 member 两处接线共用）。
 * - 环境证据只认带状态的：diag 命中（status ≥ 500 或白名单 errorCode）、传输类步骤抛错、
 *   或「等待超时 + diag 命中」。toast「无法发布」仅作旁证（service_error 字段）；
 * - 等待超时但无 diag 命中 → 按证据不足 not_run（不贴环境标签，code=STEP_TIMEOUT_EVIDENCE_INSUFFICIENT）；
 * - 其余步骤抛错 → 产品性失败（failed，STEP_ERROR）；
 * - delta 的 not_run 传导到步级（not_run），delta.code 提到步级 code；
 * - R7：env_blocked / env_evidence / 环境 code 只在动作未过时附加——发布已过但窗口内另有
 *   my-apps 500 时，不得盖掉本步的产品结论；
 * - passed = 动作本身过 且 delta 过（步骤没抛错）。
 */
export function buildSpaceRowStep(
  kind: 'publish' | 'withdraw',
  action: SpaceRowActionReading,
  delta: DirectoryDeltaVerdict,
  env: SpaceRowStepEnv,
  opts: { deltaWaived?: boolean } = {},
): SpaceRowStepResult {
  const stepError = env.step_error ?? null
  const errorClass = stepError ? classifyStepError(stepError) : null
  const stepErrorFatal = errorClass === 'fatal'
  const transportBlocked = errorClass === 'transport'
  const timeoutWithDiag = errorClass === 'timeout' && env.diag_hits.length > 0
  const timeoutNoDiag = errorClass === 'timeout' && env.diag_hits.length === 0
  // diag 命中本身就是环境信号（R4 只重分类「抛错」维度：传输=环境、超时需 diag、其余 failed）。
  const envBlocked = transportBlocked || timeoutWithDiag || env.diag_hits.length > 0
  // deltaWaived：目录对照由别处承担（所有者发布步/回到起点的撤回），delta 不参与本步判定。
  const deltaPassed = opts.deltaWaived ? true : delta.status === 'passed'
  const deltaNotRun = opts.deltaWaived ? false : delta.status === 'not_run'
  const passed = stepError === null && action.passed && deltaPassed
  const notRun = !passed && !stepErrorFatal && (envBlocked || deltaNotRun || timeoutNoDiag)
  // toast「无法发布」只是服务端拒绝的旁证（发布接口确定性 500 的客户端投影），不单独翻 not_run。
  const toastSuspect = kind === 'publish' && !passed && stepError === null && typeof action.toast === 'string' && action.toast.includes('无法发布')
  // R7/nit：环境与证据类 code 只在未通过时附加，不盖掉已通过步的结论。
  const code = !passed
    ? stepErrorFatal
      ? 'STEP_ERROR'
      : deltaNotRun
        ? (delta.code ?? 'DIRECTORY_READ_FAILED')
        : timeoutNoDiag
          ? 'STEP_TIMEOUT_EVIDENCE_INSUFFICIENT'
          : envBlocked ? `${kind.toUpperCase()}_ENV_BLOCKED` : undefined
    : undefined
  const evidence: string[] = []
  for (const hit of env.diag_hits) {
    evidence.push(`diag: admin_request_failed ${hit.method ?? '?'} ${hit.path ?? '?'} status=${hit.status ?? '?'} errorCode=${hit.error_code ?? '?'} ts=${hit.ts ?? '?'}`)
  }
  if (stepError) {
    evidence.push(`step_error(${errorClass === 'transport' ? '传输类，按环境' : errorClass === 'timeout' ? (timeoutWithDiag ? '超时+diag 命中，按环境' : '超时无 diag，按证据不足') : '非超时/传输类，按产品失败'}): ${stepError}`)
  }
  if (toastSuspect) evidence.push(`toast 旁证(不单独构成环境证据): ${action.toast ?? ''}`)
  return {
    ...action,
    delta_status: delta.status,
    delta_observed: delta.observed,
    code,
    passed,
    not_run: notRun,
    // R7：环境标签只在动作未过时附加。
    env_blocked: !passed && envBlocked ? true : undefined,
    service_error: toastSuspect || undefined,
    env_evidence: !passed && evidence.length > 0 ? evidence : undefined,
    directory_contains: deltaPassed,
  }
}

/** 行/条目解析结果：id 优先、同名唯一兜底；同名多行记 ambiguous（不点击）。 */
export interface RowResolution<Row> {
  row: Row | null
  ambiguous: boolean
  matched_by: 'id' | 'unique_name' | null
  same_name_count: number
  /** id 有记录但没命中（N11：此时不允许按名字点另一行，调用方记 not_run）。 */
  id_missed: boolean
}

/**
 * 按 id 圈定一行（N11 语义收紧）：
 * - id 有记录：只按 id 命中；没命中就是没命中（id_missed=true），**绝不按名字点另一行**
 *   （本轮记下的 id 没找到，说明行被删/换，名字兜底会打到别的轮次的行）；
 * - id 为 null（旧格式状态）：才允许「名字恰好唯一」兜底（同名行数 ≠ 1 一律 ambiguous）。
 * 判定修复（H3）：不按标题取第一行、不排除硬编码 UUID——同名多行就是歧义，调用方记
 * SPACE_ROW_AMBIGUOUS → not_run，不点击。
 */
export function resolveByIdOrUniqueName<Row>(
  rows: Row[],
  id: string | null | undefined,
  name: string | null | undefined,
  idOf: (row: Row) => string | null | undefined,
  nameOf: (row: Row) => string | null | undefined,
): RowResolution<Row> {
  const miss: RowResolution<Row> = { row: null, ambiguous: false, matched_by: null, same_name_count: 0, id_missed: false }
  const wantedName = name === null || name === undefined || name === '' ? null : name
  const idRecorded = id !== null && id !== undefined && id !== ''
  if (idRecorded) {
    const byId = rows.find((row) => idOf(row) === id)
    if (byId) return { row: byId, ambiguous: false, matched_by: 'id', same_name_count: 1, id_missed: false }
    // id 有记录但没命中：不按名字兜底（N11）。
    return { ...miss, id_missed: true }
  }
  if (!wantedName) return miss
  const sameName = rows.filter((row) => nameOf(row) === wantedName)
  if (sameName.length === 1) {
    return { row: sameName[0] as Row, ambiguous: false, matched_by: 'unique_name', same_name_count: 1, id_missed: false }
  }
  if (sameName.length > 1) {
    return { row: null, ambiguous: true, matched_by: null, same_name_count: sameName.length, id_missed: false }
  }
  return miss
}

/**
 * 阶段结果与本次 setup 的绑定校验（H2，纯函数）：generated_at 必须 ≥ setup.saved_at、
 * repo_head / session_id 与 setup 一致（两侧都有值才比）。任一不满足即绑定失败——
 * 阶段结果可能是旧轮次/旧构建的遗留文件，对应场景一律 not_run。
 */
export interface SpaceSetupBindingFacts {
  saved_at?: string | null
  repo_head?: string | null
  session_id?: string | null
}

export interface PhaseBindingVerdict {
  ok: boolean
  problems: string[]
  checked: string[]
}

export function judgePhaseBinding(
  setup: SpaceSetupBindingFacts,
  phase: { generated_at?: string; repo_head?: string | null; session_id?: string | null },
): PhaseBindingVerdict {
  const problems: string[] = []
  const checked: string[] = []
  if (setup.saved_at) {
    checked.push('generated_at')
    if (!phase.generated_at) problems.push('result.generated_at 缺失')
    else {
      const savedMs = new Date(setup.saved_at).getTime()
      const genMs = new Date(phase.generated_at).getTime()
      if (!Number.isFinite(genMs) || genMs < savedMs) {
        problems.push(`result.generated_at（${phase.generated_at}）早于 setup.saved_at（${setup.saved_at}）：旧轮次/旧构建的遗留结果`)
      }
    }
  } else {
    problems.push('setup.saved_at 缺失（setup 状态不可用，绑定无从谈起）')
  }
  if (setup.repo_head && phase.repo_head) {
    checked.push('repo_head')
    if (setup.repo_head !== phase.repo_head) problems.push(`repo_head 不一致：setup=${setup.repo_head}，本次结果=${phase.repo_head}（构建换了）`)
  }
  if (setup.session_id && phase.session_id) {
    checked.push('session_id')
    if (setup.session_id !== phase.session_id) problems.push(`session_id 不一致：setup=${setup.session_id}，本次结果=${phase.session_id}`)
  }
  return { ok: problems.length === 0, problems, checked }
}

// ------------------------------------------------------------------ 纯函数：conclude-space 判定

/** 状态常量沿用 apps-refactor-lib 的同表（不重复定义）。 */
export const SPACE_CONCLUSION_STATUSES = CONCLUSION_STATUSES
export type SpaceConclusionStatus = (typeof SPACE_CONCLUSION_STATUSES)[number]

export interface SpaceConclusion {
  scenario_id: string
  status: SpaceConclusionStatus
  observed: string
  evidence: string[]
}

/** 阶段结果与本次 setup 的绑定校验投影（conclude-space 算好后塞进各阶段输入）。 */
export interface SpaceBindingProjection {
  ok: boolean
  problems: string[]
}

/** conclude-space 读取的阶段结果包（各子命令 result.json 的只读投影）。 */
export interface SpaceConcludeInputs {
  setup?: {
    status?: string
    app_a?: { app_id?: string | null; title?: string | null; saved_local?: boolean; local_item_id?: string | null; local_item_label?: string | null }
    app_b?: { app_id?: string | null; title?: string | null; saved_space?: boolean; myapps_row_id?: string | null; myapps_row_name?: string | null }
  }
  home?: {
    status?: string
    binding?: SpaceBindingProjection
    reading?: {
      my_apps?: { present?: boolean; loading?: boolean; error?: boolean; title?: string | null; count_badge?: string | null; subtitle?: string | null }
      counts?: { local: number; space: number }
      local_items?: Array<{ testid?: string; label?: string | null; badge_local?: boolean }>
      space_rows?: Array<{ identity_key?: string | null; name?: string | null; badge_saved?: boolean; publish_state?: string | null; buttons?: Array<{ testid?: string }> }>
      directory?: { title?: string | null; rows?: string[] }
      forbidden_scan?: { read_ok?: boolean; section_present?: boolean; matches?: Array<{ word: string; context: string }> }
      forbidden_word_matches?: Array<{ word: string; context: string }>
    }
    all_apps?: { entry_found?: boolean; page_title?: string | null }
    local_open?: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; code?: string; toast?: string | null; observed?: string }
    local_remove?: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; code?: string; count_before?: string | null; count_after?: string | null }
    publish?: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; service_error?: boolean; toast?: string | null; badge_after?: string | null; directory_contains?: boolean; code?: string }
    withdraw?: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; service_error?: boolean; toast?: string | null; badge_after?: string | null; directory_contains?: boolean; code?: string; note?: string }
    save_failure?: { status?: string; text?: string | null; verdict?: SaveFailureVerdict; restore?: { ok: boolean; note?: string } }
  }
  personal?: {
    status?: string
    binding?: SpaceBindingProjection
    switch?: { passed?: boolean; current_label?: string | null }
    reading?: {
      my_apps?: { present?: boolean; loading?: boolean; error?: boolean; title?: string | null; count_badge?: string | null; subtitle?: string | null }
      counts?: { local: number; space: number }
      space_rows?: Array<{ buttons?: Array<{ testid?: string }> }>
    }
    local_open?: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; code?: string }
    local_remove?: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; code?: string }
  }
  member?: {
    status?: string
    binding?: SpaceBindingProjection
    publish?: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; service_error?: boolean; toast?: string | null }
    before_publish?: MemberDirectoryVerdict & { directory?: string[] }
    after_publish?: MemberDirectoryVerdict & { directory?: string[] }
  }
}

const noEvidence = (scenarioId: string): SpaceConclusion => ({
  scenario_id: scenarioId,
  status: 'not_run',
  observed: '对应阶段结果缺失（该阶段没跑或没写出 result.json）',
  evidence: [],
})

/** 段状态组合：任一 failed → failed；否则任一 not_run → not_run；否则任一 not_applicable → not_applicable；全过才 passed。 */
export function combineSpaceStatuses(segments: Array<SpaceConclusionStatus>): SpaceConclusionStatus {
  if (segments.includes('failed')) return 'failed'
  if (segments.includes('not_run')) return 'not_run'
  if (segments.includes('not_applicable_on_this_build')) return 'not_applicable_on_this_build'
  return 'passed'
}

/**
 * 单步结果投影 → 段状态。规则：
 * - passed=true → passed；
 * - 显式 not_run / env_blocked（带状态的证据：diag 5xx、白名单 errorCode、超时类抛错）/
 *   歧义与缺证据类 code → not_run；
 * - service_error（toast「无法发布」）只是旁证，**不单独**构成 not_run（N6）——没有带状态
 *   证据时按产品失败记 failed；
 * - 其余（产品性失败）→ failed。
 */
export function stepSegmentStatus(
  step: { passed?: boolean; not_run?: boolean; env_blocked?: boolean; service_error?: boolean; code?: string } | undefined,
): SpaceConclusionStatus {
  if (!step) return 'not_run'
  if (step.passed === true) return 'passed'
  if (step.not_run === true || step.env_blocked === true) return 'not_run'
  if (step.code === 'SPACE_ROW_AMBIGUOUS' || step.code === 'LOCAL_ITEM_AMBIGUOUS' || step.code === 'LOCAL_OPEN_NO_NEW_TARGET' || step.code === 'TOPBAR_TAB_MARKERS_MISSING' || step.code === 'TOPBAR_TAB_APP_ID_MISSING' || step.code === 'TAB_ID_NOT_FOUND' || step.code === 'LOCAL_OPEN_BASELINE_UNAVAILABLE' || step.code === 'LOCAL_OPEN_ALREADY_ACTIVE' || step.code === 'LOCAL_OPEN_GUEST_UNHEALTHY' || step.code === 'LOCAL_ITEM_ID_MISSED' || step.code === 'SPACE_ROW_ID_MISSED' || step.code === 'STEP_TIMEOUT_EVIDENCE_INSUFFICIENT') return 'not_run'
  return 'failed'
}

const bindingBlocked = (phase: { binding?: SpaceBindingProjection } | undefined): string | null => {
  if (phase?.binding && phase.binding.ok === false) {
    // 只给事实，不带结论后缀（各场景统一加「绑定失败先于一切段判定」与处置说明，nit）。
    return `结果与本次 setup 绑定失败（${phase.binding.problems.join('；')}）`
  }
  return null
}

/**
 * conclude-space 的单场景判定（纯函数，单测覆盖）。六个场景，全部拆段组合
 * （combineSpaceStatuses：failed > not_run > not_applicable > passed）：
 * - APPNAME-02：标题「我的应用」+ 徽标 = 本机 + 空间 + 本轮 A/B 两类标记与 setup 事实一致（id 绑定）。
 * - APPNAME-03：目录标题「空间应用」+ 全部空间应用入口与页面标题 + 「我的应用」分区旧说法扫描。
 * - APPNAME-05：本机打开 + 本机移除（计数减一）+ 发布入目录 + 撤回出目录（每段独立三态）。
 * - APPNAME-06：三段——企业（副标题带发布条款 + 行上有发布入口）/ 个人副标题 / 个人无发布入口；
 *   个人段受 switch.passed、personal.status、绑定校验门控，0 行记 not_run（不再空态通过）。
 * - APPNAME-08：保存失败提示是新文案且无旧文案；没触发或文件没还原就 not_run。
 * - APPNAME-09：成员两步目录判定；「泄漏」是产品性失败，不被发布侧环境受阻掩盖。
 */
export function judgeSpaceScenario(scenarioId: string, inputs: SpaceConcludeInputs): SpaceConclusion {
  const base = (status: SpaceConclusionStatus, observed: string, evidence: string[]): SpaceConclusion =>
    ({ scenario_id: scenarioId, status, observed, evidence })

  if (scenarioId === 'APPNAME-02') {
    const home = inputs.home
    if (!home?.reading) return noEvidence(scenarioId)
    // N4：绑定失败先于一切段判定（旧遗留文件直接 not_run，不进入 failed/not_run 混合逻辑）。
    const bindingProblem = bindingBlocked(home)
    if (bindingProblem) {
      return base('not_run', `绑定失败先于一切段判定：${bindingProblem}——本结果按旧轮次/旧构建遗留处理`, ['home/result.json', 'setup/state.json'])
    }
    const reading = home.reading
    // N10：分区不在/加载中/错误态 → not_run，不判 failed。
    if (!myAppsSectionReadOk(reading)) {
      const myApps = reading.my_apps ?? {}
      return base('not_run', `「我的应用」分区读数不可信（present=${String(myApps.present ?? '?')}，loading=${String(myApps.loading ?? '?')}，error=${String(myApps.error ?? '?')}）——判 not_run 不判 failed`, ['home/result.json', 'home/home.png'])
    }
    const counts = reading.counts
    const titleOk = reading.my_apps?.title === SPACE_LABELS.myAppsTitle
    const titleStatus: SpaceConclusionStatus = titleOk ? 'passed' : 'failed'
    let countStatus: SpaceConclusionStatus
    let countFact: string
    if (!counts) {
      countStatus = 'not_run'
      countFact = '计数读数缺（reading.counts 不在），徽标不变式无法核对'
    } else {
      const verdict = judgeCountBadge(reading.my_apps?.count_badge ?? null, counts.local, counts.space)
      countStatus = verdict.passed ? 'passed' : 'failed'
      countFact = verdict.observed
    }
    // 标记段：两行各自的仅本机/已保存标记必须与 setup 事实一致，且按 id 绑定本轮 A/B（M1）。
    const appA = inputs.setup?.app_a
    const appB = inputs.setup?.app_b
    let badgeStatus: SpaceConclusionStatus
    let badgeFact: string
    if (!appA?.app_id || !appB?.app_id) {
      badgeStatus = 'not_run'
      badgeFact = 'setup 事实缺 A/B 的 appId（setup 没跑或状态不可用），标记无法绑定本轮'
    } else {
      const localItems = reading.local_items ?? []
      const spaceRows = reading.space_rows ?? []
      const expectedLocalTestId = localItemTestId(appA.local_item_id ?? `gen-ui-app-${appA.app_id}`)
      const localResolution = resolveByIdOrUniqueName(localItems, expectedLocalTestId, appA.title ?? null, (item) => item.testid, (item) => item.label ?? null)
      const rowResolution = resolveByIdOrUniqueName(spaceRows, appB.myapps_row_id ?? null, appB.myapps_row_name ?? appB.title ?? null, (row) => row.identity_key ?? null, (row) => row.name ?? null)
      if (localResolution.ambiguous || rowResolution.ambiguous) {
        badgeStatus = 'not_run'
        badgeFact = `同名条目歧义（本机同名 ${localResolution.same_name_count} 行，空间同名 ${rowResolution.same_name_count} 行）：标记绑定到哪一行说不清（SPACE_ROW_AMBIGUOUS）`
      } else if (localResolution.id_missed || rowResolution.id_missed) {
        // N11：id 有记录但没命中——绑定断掉，不按名字凑（凑上的标记可能属于别的轮次的行）。
        badgeStatus = 'not_run'
        badgeFact = `本轮记录的 id 没命中（本机项 ${localResolution.id_missed ? expectedLocalTestId : '—'}，空间行 ${rowResolution.id_missed ? appB.myapps_row_id : '—'}）：不按名字凑绑定，记 not_run`
      } else if (!localResolution.row || !rowResolution.row) {
        badgeStatus = 'failed'
        badgeFact = `本轮 A 的本机项（${expectedLocalTestId}）${localResolution.row ? '在' : '没找到'}，B 的空间行（${appB.myapps_row_id ?? appB.myapps_row_name ?? appB.app_id}）${rowResolution.row ? '在' : '没找到'}——标记核对做不了，读数与 setup 不一致算产品问题`
      } else {
        const localOk = localResolution.row.badge_local === true
        const savedOk = rowResolution.row.badge_saved === true
        badgeStatus = localOk && savedOk ? 'passed' : 'failed'
        badgeFact = `本机项「${localResolution.row.label ?? '?'}」仅本机标记=${localOk ? '在' : '缺'}；空间行「${rowResolution.row.name ?? '?'}」已保存标记=${savedOk ? '在' : '缺'}（按 id 绑定本轮 A/B）`
      }
    }
    const segments: Array<SpaceConclusionStatus> = [titleStatus, countStatus, badgeStatus]
    const facts = [
      `标题=${reading.my_apps?.title ?? '?'}（${titleOk ? '对' : '不对'}）`,
      countFact,
      badgeFact,
      `本机项=${reading.local_items?.length ?? 0}，空间行=${reading.space_rows?.length ?? 0}`,
    ]
    if (home.status !== undefined && home.status !== 'ok') facts.push(`home 阶段 status=${home.status}`)
    return base(combineSpaceStatuses(segments), facts.join('；'), ['home/result.json', 'home/home.png', 'setup/state.json'])
  }

  if (scenarioId === 'APPNAME-03') {
    const home = inputs.home
    if (!home?.reading) return noEvidence(scenarioId)
    // N4：绑定失败先于一切段判定（包括本应 failed 的目录标题/旧说法命中也不成立）。
    const bindingProblem = bindingBlocked(home)
    if (bindingProblem) {
      return base('not_run', `绑定失败先于一切段判定：${bindingProblem}——本结果按旧轮次/旧构建遗留处理`, ['home/result.json', 'setup/state.json'])
    }
    const reading = home.reading
    const directoryTitle = reading.directory?.title ?? null
    const directoryOk = directoryTitle === SPACE_LABELS.directoryTitle
    const directoryStatus: SpaceConclusionStatus = directoryOk ? 'passed' : 'failed'
    const allApps = home.all_apps ?? {}
    const entryStatus: SpaceConclusionStatus = allApps.entry_found !== true
      ? 'not_applicable_on_this_build'
      : allApps.page_title === SPACE_LABELS.allAppsEntry ? 'passed' : 'failed'
    // 旧说法扫描段（M5）：限定「我的应用」分区（data-testid 定位）；分区不在 → not_applicable；
    // 扫描读数失败 → not_run；命中 → failed。
    const scan = reading.forbidden_scan
    let scanStatus: SpaceConclusionStatus
    let scanFact: string
    if (scan && scan.read_ok === false) {
      scanStatus = 'not_run'
      scanFact = '「我的应用」分区旧说法扫描读数失败（分区没读到/evaluate 抛错）'
    } else if (!scan && (reading.forbidden_word_matches?.length ?? 0) > 0) {
      // 旧投影兜底：只有命中列表、没有扫描元数据时按命中判（有命中即违规，不因字段旧而漏判）。
      scanStatus = 'failed'
      scanFact = `旧说法命中（旧投影）=${JSON.stringify(reading.forbidden_word_matches).slice(0, 300)}`
    } else if (!scan || scan.section_present === false) {
      scanStatus = 'not_applicable_on_this_build'
      scanFact = '「我的应用」分区不在首页上，旧说法扫描没有范围'
    } else {
      const matches = scan.matches ?? []
      scanStatus = matches.length > 0 ? 'failed' : 'passed'
      scanFact = `「我的应用」分区旧说法命中=${matches.length === 0 ? '无' : JSON.stringify(matches).slice(0, 300)}`
    }
    const facts = [
      `目录分区标题=${directoryTitle ?? '?'}（${directoryOk ? '对' : '不对'}）`,
      `全部空间应用入口=${allApps.entry_found === true ? '有' : '未找到'}，页面标题=${allApps.page_title ?? '(未读到)'}`,
      scanFact,
    ]
    const segments: Array<SpaceConclusionStatus> = [directoryStatus, entryStatus, scanStatus]
    // 入口缺失视为本构建不含该功能（源码里 AllAppsView 无渲染方佐证），其余段照判。
    if (allApps.entry_found !== true) facts.push('首页没有「全部空间应用」入口：视为本构建不含全部应用页功能')
    return base(combineSpaceStatuses(segments), facts.join('；'), ['home/result.json', 'home/home.png'])
  }

  if (scenarioId === 'APPNAME-05') {
    const home = inputs.home
    if (!home) return noEvidence(scenarioId)
    // N4：绑定失败先于一切段判定。
    const bindingProblem = bindingBlocked(home)
    if (bindingProblem) {
      return base('not_run', `绑定失败先于一切段判定：${bindingProblem}——本结果按旧轮次/旧构建遗留处理`, ['home/result.json'])
    }
    const openStatus = stepSegmentStatus(home.local_open)
    const removeStatus = stepSegmentStatus(home.local_remove)
    const publishStatus = stepSegmentStatus(home.publish)
    const withdrawStatus = stepSegmentStatus(home.withdraw)
    const describe = (status: SpaceConclusionStatus, passText: string, failText: string): string =>
      status === 'passed' ? passText : status === 'not_run' ? `未跑/环境受阻（${failText}）` : `未过（${failText}）`
    const facts = [
      `本机打开=${describe(openStatus, '通过', home.local_open?.code ?? home.local_open?.toast ?? '无读数')}`,
      `本机移除=${describe(removeStatus, `通过（计数 ${home.local_remove?.count_before ?? '?'}→${home.local_remove?.count_after ?? '?'}）`, home.local_remove?.code ?? '无读数')}`,
      `发布=${describe(publishStatus, `通过（提示=${home.publish?.toast ?? '?'}，徽标=${home.publish?.badge_after ?? '?'}，入目录=${home.publish?.directory_contains === true ? '是' : '否'}）`, home.publish?.toast ?? home.publish?.code ?? '无读数')}`,
      `撤回=${describe(withdrawStatus, `通过（提示=${home.withdraw?.toast ?? '?'}，徽标=${home.withdraw?.badge_after ?? '?'}，出目录=${home.withdraw?.directory_contains === false ? '是' : '否'}）`, home.withdraw?.code ?? home.withdraw?.toast ?? '无读数')}`,
    ]
    if (home.publish?.env_blocked === true || home.publish?.service_error === true || home.withdraw?.env_blocked === true) {
      facts.push('发布/撤回半边的环境受阻证据（diag status≥500 或白名单 errorCode；toast 仅旁证，见 home/result.json 的 env_evidence）：该段记 not_run，不算产品 failed')
    }
    const segments: Array<SpaceConclusionStatus> = [openStatus, removeStatus, publishStatus, withdrawStatus]
    return base(combineSpaceStatuses(segments), facts.join('；'), ['home/result.json', 'home/local-open.png', 'home/published.png', 'home/withdrawn.png'])
  }

  if (scenarioId === 'APPNAME-06') {
    const home = inputs.home
    const personal = inputs.personal
    const segments: Array<SpaceConclusionStatus> = []
    const facts: string[] = []
    // 段一：企业（副标题 + 行上发布入口）。home 的绑定失败门控企业段（个人段不受牵连）。
    if (!home?.reading) {
      segments.push('not_run')
      facts.push('企业段：home 阶段读数缺（阶段没跑或读数失败）')
    } else if (!myAppsSectionReadOk(home.reading)) {
      // N10：分区 present/loading/error 任一异常 → 该段 not_run（不判 failed）。
      segments.push('not_run')
      const myApps = home.reading.my_apps ?? {}
      facts.push(`企业段：「我的应用」分区读数不可信（present=${String(myApps.present ?? '?')}，loading=${String(myApps.loading ?? '?')}，error=${String(myApps.error ?? '?')}）`)
    } else {
      // R6：绑定失败先于一切段判定——企业段（副标题/发布入口）也 not_run，不沿用旧例外。
      const bindingProblem = bindingBlocked(home)
      if (bindingProblem) {
        segments.push('not_run')
        facts.push(`企业段：绑定失败先于一切段判定（${bindingProblem}）`)
      } else {
        const subtitle = judgeSubtitle('enterprise', home.reading.my_apps?.subtitle ?? null)
        const entry = judgePublishEntry('enterprise', home.reading.space_rows ?? [])
        segments.push(combineSpaceStatuses([subtitle.passed ? 'passed' : 'failed', entry.status]))
        facts.push(`企业副标题：${subtitle.observed}（期望 ${subtitle.expected}）`, `企业发布入口：${entry.observed}`)
      }
    }
    // 段二/段三门控（N9）：副标题段不依赖 setup、不被绑定门控压住；绑定失败只门控
    // 「个人无发布入口」段（它绑定本轮行）。
    const personalBaseGate = (): string | null => {
      if (!personal) return 'personal 阶段没跑'
      if (personal.switch && personal.switch.passed === false) return `个人空间切换没成功（switch.passed=false，当前=${personal.switch.current_label ?? '?'}），读数不来自个人空间`
      if (personal.status === 'error') return 'personal 阶段异常收场，读数不可信'
      if (!personal.reading) return 'personal 阶段没留下首页读数'
      if (!myAppsSectionReadOk(personal.reading)) {
        const myApps = personal.reading.my_apps ?? {}
        return `「我的应用」分区读数不可信（present=${String(myApps.present ?? '?')}，loading=${String(myApps.loading ?? '?')}，error=${String(myApps.error ?? '?')}）`
      }
      return null
    }
    const subtitleGate = personalBaseGate()
    // R5：personal 的 402/横幅路径在 CLI 里必然绑定失败（personal/state.json 没生成），
    // 入口段会先被绑定门控——此时把该 personal.status 对应的环境原因追加进门控文字，
    // 否则 402 原因永远到不了结论（死代码）。
    const personalEnvReason = (status: string | undefined): string | null => {
      if (status === 'setup_not_run_credit_402') return 'personal 阶段 status=setup_not_run_credit_402：个人空间模型 402（POLO_INSUFFICIENT_CREDIT，环境受阻），setup 没跑成、personal/state.json 未生成'
      if (status === 'setup_blocked_by_composer_gate') return 'personal 阶段 status=setup_blocked_by_composer_gate：输入框被余额横幅取代（环境受阻），setup 没跑成、personal/state.json 未生成'
      if (status === 'no_project_in_personal_space') return 'personal 阶段 status=no_project_in_personal_space：个人空间没有指定项目，setup 没跑、personal/state.json 未生成'
      return null
    }
    const entryGate = subtitleGate
      ? subtitleGate
      : personal?.binding && personal.binding.ok === false
        ? `personal 结果与本次 setup 绑定失败（${personal.binding.problems.join('；')}）${personalEnvReason(personal.status) ? `；原因：${personalEnvReason(personal.status)}` : ''}`
        : null
    if (subtitleGate) {
      segments.push('not_run')
      facts.push(`个人副标题段：${subtitleGate}`)
    } else {
      const subtitle = judgeSubtitle('personal', personal?.reading?.my_apps?.subtitle ?? null)
      segments.push(subtitle.passed ? 'passed' : 'failed')
      facts.push(`个人副标题：${subtitle.observed}（期望 ${subtitle.expected}）${personal?.binding && personal.binding.ok === false ? `（注：${personal.binding.problems.join('；')}，但不影响副标题判读）` : ''}`)
    }
    if (entryGate) {
      segments.push('not_run')
      facts.push(`个人发布入口段：${entryGate}`)
    } else {
      const entry = judgePublishEntry('personal', personal?.reading?.space_rows ?? [])
      if (entry.status === 'not_run') {
        const reasonByPersonalStatus: Record<string, string> = {
          setup_not_run_credit_402: '个人空间模型 402（POLO_INSUFFICIENT_CREDIT，环境受阻）：setup 没跑成，personal/state.json 未生成，依赖本轮应用的段（含本段与打开/移除）没有可验证对象',
          setup_blocked_by_composer_gate: '个人空间输入框被横幅取代（环境受阻）：setup 没跑成，personal/state.json 未生成，依赖本轮应用的段没有可验证对象',
          no_project_in_personal_space: '个人空间没有指定项目：setup 没跑，personal/state.json 未生成，依赖本轮应用的段没有可验证对象',
        }
        const reason = personal?.status !== undefined ? reasonByPersonalStatus[personal.status] : undefined
        facts.push(`个人发布入口段：${entry.observed}${reason ? `；原因：${reason}` : ''}`)
      } else {
        facts.push(`个人发布入口段：${entry.observed}`)
      }
      segments.push(entry.status)
    }
    return base(combineSpaceStatuses(segments), facts.join('；'), ['home/result.json', 'personal/result.json'])
  }

  if (scenarioId === 'APPNAME-08') {
    const home = inputs.home
    const failure = home?.save_failure
    if (!home || !failure) return noEvidence(scenarioId)
    // N4：绑定失败先于一切段判定（08 之前完全不校验，是漏检）。
    const bindingProblem = bindingBlocked(home)
    if (bindingProblem) {
      return base('not_run', `绑定失败先于一切段判定：${bindingProblem}——本结果按旧轮次/旧构建遗留处理`, ['home/result.json'])
    }
    if (failure.status === 'not_run') {
      return base('not_run', `失败场景没触发：${failure.text ?? '无原因记录'}`, ['home/result.json'])
    }
    if (failure.restore && failure.restore.ok === false) {
      return base('not_run', `index.html 没还原成功（${failure.restore.note ?? '无说明'}）：实例里残留被挪走的应用文件，证据链不完整，先处理 pending-restore 再复跑`, ['home/result.json'])
    }
    const verdict = failure.verdict
    if (!verdict) return base('not_run', '失败文案没读到（截图与读数见 result.json）', ['home/result.json'])
    return base(
      verdict.passed ? 'passed' : 'failed',
      `失败提示原文=「${failure.text ?? ''}」；新文案命中=${JSON.stringify(verdict.matched_new)}；旧文案命中=${JSON.stringify(verdict.matched_old)}；文件还原=${failure.restore ? (failure.restore.ok ? `成功${failure.restore.note ? `（${failure.restore.note}）` : ''}` : '失败') : '（旧结果无还原记录）'}`,
      ['home/result.json', 'home/save-failure.png'],
    )
  }

  if (scenarioId === 'APPNAME-09') {
    const member = inputs.member
    if (!member) return noEvidence(scenarioId)
    // N4：绑定失败先于一切段判定。
    const bindingProblem = bindingBlocked(member)
    if (bindingProblem) {
      return base('not_run', `绑定失败先于一切段判定：${bindingProblem}——本结果按旧轮次/旧构建遗留处理`, ['member/result.json', 'setup/state.json'])
    }
    const statusOf = (v: { status?: string; passed?: boolean; not_run?: boolean }): DirectoryStepStatus => {
      if (v.status === 'passed' || v.status === 'failed' || v.status === 'not_run') return v.status
      if (v.not_run === true) return 'not_run'
      return v.passed === true ? 'passed' : 'failed'
    }
    // N8：发布前「泄漏」是产品性失败，优先于 after 缺失——只要 before failed 就直接 failed
    //（after 没跑到也不能把已发生的泄漏降级成 not_run）。
    if (member.before_publish) {
      const before = statusOf(member.before_publish)
      if (before === 'failed') {
        return base('failed', `${member.before_publish.observed}${member.after_publish ? `；${member.after_publish.observed}` : '；after 读数缺失（不影响：发布前已泄漏）'}`, ['member/result.json', 'member/member-before.png'])
      }
    }
    if (!member.before_publish || !member.after_publish) {
      // 两步读数缺一步，但失败原因若是发布侧环境受阻（带状态证据），写明后记 not_run（证据在 member/result.json）。
      const blocked = member.publish?.env_blocked === true
      return base('not_run', `成员两步目录读数缺一步（前=${member.before_publish ? '有' : '缺'}，后=${member.after_publish ? '有' : '缺'}）${blocked ? `；原因：所有者侧发布被服务端挡（提示=${member.publish?.toast ?? '?'}），发布后目录无法形成` : ''}`, ['member/result.json'])
    }
    const before = statusOf(member.before_publish)
    const afterRaw = statusOf(member.after_publish)
    // 环境受阻只认带状态的证据（diag 5xx / 白名单 errorCode / 超时类抛错）；toast 旁证不降级。
    const envBlocked = member.publish?.env_blocked === true
    // 发布生效面被服务端挡住时，「发布后不可见」不能算产品违规（发布根本没发生）→ 该段降级 not_run；
    // 但发布前的「泄漏」是产品性失败，不随环境标记降级。
    const after: SpaceConclusionStatus = afterRaw === 'failed' && envBlocked ? 'not_run' : afterRaw
    const segments: Array<SpaceConclusionStatus> = [before, after]
    const combined = combineSpaceStatuses(segments)
    const facts = [member.before_publish.observed, member.after_publish.observed]
    if (envBlocked) facts.push(`发布生效面被服务端挡住（提示=${member.publish?.toast ?? '?'}，env_blocked）：after 段失败不记产品 failed`)
    return base(combined, facts.join('；'), ['member/result.json', 'member/member-before.png', 'member/member-after.png'])
  }

  return base('not_run', `未知场景 ${scenarioId}`, [])
}

/** 六个场景全部映射（conclude-space 主体，纯函数）。 */
export function mapSpaceConclusions(inputs: SpaceConcludeInputs): Record<string, SpaceConclusion> {
  const ids = ['APPNAME-02', 'APPNAME-03', 'APPNAME-05', 'APPNAME-06', 'APPNAME-08', 'APPNAME-09']
  const out: Record<string, SpaceConclusion> = {}
  for (const id of ids) out[id] = judgeSpaceScenario(id, inputs)
  return out
}

// ------------------------------------------------------------------ 主窗口前置与稳定等待

/**
 * 实例窗口可能被最小化/隐藏（renderer visibilityState=hidden，启动 splash 盖住全部，
 * 点击与截图都做不了）。实测：对进程做 macOS 前置（osascript System Events frontmost）
 * 后 splash 自动解开。只在读到 hidden 时才前置，避免无故抢焦点。
 */
export async function ensureWindowVisible(main: CdpSession, session: SessionInfo): Promise<{ visibility: string; activated: boolean }> {
  let visibility = await evaluate<string>(main, 'document.visibilityState').catch(() => 'unknown')
  if (visibility === 'visible') return { visibility, activated: false }
  const pid = session.pid
  if (!pid || !Number.isFinite(pid)) return { visibility, activated: false }
  const script = `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`
  try {
    const result = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 10_000 })
    if (result.status !== 0) {
      throw new CdpError(`前置实例进程失败（pid=${pid}）：${redactSecrets(result.stderr || String(result.status)).slice(0, 160)}`)
    }
  } catch (error) {
    if (error instanceof CdpError) throw error
    throw new CdpError(`前置实例进程失败（pid=${pid}）：${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 160)}`)
  }
  for (let i = 0; i < 10; i++) {
    await sleep(800)
    visibility = await evaluate<string>(main, 'document.visibilityState').catch(() => 'unknown')
    if (visibility === 'visible') return { visibility, activated: true }
  }
  return { visibility, activated: true }
}

/** 通用稳定等待：读数 JSON 串连续两次一致才算稳（列表/徽标延迟落位用）。内部实现共用。 */
async function readStableInternal<T>(read: () => Promise<T>, timeoutMs: number, intervalMs: number, requireOk: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = await read()
  let signature = JSON.stringify(last)
  for (;;) {
    await sleep(intervalMs)
    const next = await read()
    const nextSignature = JSON.stringify(next)
    const changed = nextSignature !== signature
    last = next
    signature = nextSignature
    if (!changed && requireOk(next)) return next
    if (Date.now() >= deadline) return next
  }
}

// ------------------------------------------------------------------ 聊天区读数与环境故障分类

/** 最小 DOM 形状：probe 函数只用到这几个方法（真实 document 与单测假 DOM 都满足）。 */
export interface ProbeElement {
  querySelector(selector: string): ProbeElement | null
  querySelectorAll?(selector: string): ArrayLike<ProbeElement>
  getBoundingClientRect(): { width: number; height: number; top: number; bottom: number; x: number; y: number }
  innerText?: string
  textContent?: string | null
  getAttribute?(name: string): string | null
  className?: string
}

export interface ProbeDocument {
  querySelectorAll(selector: string): ArrayLike<ProbeElement>
}

export interface ChatAreaProbeResult {
  read_ok: boolean
  /** 选择器命中的元素总数 / 可见数 / 干净数（不含 session-row 后代的可见聊天滚动区）。 */
  matched: number
  visible: number
  clean: number
  text: string | null
}

/**
 * 聊天区读数探针（自包含，CDP 侧用 `(${probeChatArea})(document, cfg)` 执行，单测直接喂假 DOM）。
 * 按 CHAT_AREA_SELECTORS.chatViewport 找聊天滚动区：要求恰好 1 个可见匹配且不含
 * session-row 后代（左侧栏会话列表的滚动区不满足后者），否则 read_ok=false（读数失败）。
 */
export function probeChatArea(doc: ProbeDocument, cfg: { viewportSelector: string; sessionRowSelector: string; maxChars: number }): ChatAreaProbeResult {
  const all = Array.from(doc.querySelectorAll(cfg.viewportSelector))
  const visible = all.filter((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  })
  const clean = visible.filter((el) => !el.querySelector(cfg.sessionRowSelector))
  if (clean.length !== 1) {
    return { read_ok: false, matched: all.length, visible: visible.length, clean: clean.length, text: null }
  }
  const el = clean[0] as ProbeElement
  const text = ((el.innerText ?? el.textContent ?? '') as string).slice(0, cfg.maxChars)
  return { read_ok: true, matched: all.length, visible: visible.length, clean: clean.length, text }
}

/** 在主窗口读聊天区文字（失败返回 read_ok=false，不编造空读数）。 */
export async function readChatAreaText(main: CdpSession): Promise<ChatAreaProbeResult> {
  const cfg = { viewportSelector: CHAT_AREA_SELECTORS.chatViewport, sessionRowSelector: CHAT_AREA_SELECTORS.sessionRow, maxChars: 3000 }
  const expression = `(${probeChatArea.toString()})(document, ${JSON.stringify(cfg)})`
  return evaluate<ChatAreaProbeResult>(main, expression).catch(() => ({ read_ok: false, matched: 0, visible: 0, clean: 0, text: null }))
}

/**
 * 模型/鉴权/管理服务故障时聊天区会出现的类型化报错文字（2026-12-12 实测）。
 * 出现任一即环境受阻（env_blocked），不得记 failed，更不得判 passed。
 */
export const CHAT_ENV_ERROR_SNIPPETS = [
  'No connection slug available',
  'Token expired, refreshing session',
  'Authentication Failed',
  'Unable to authenticate. Your API key may be invalid or expired.',
  'Not logged in',
] as const

/** 聊天区报错气泡的「显示技术详情」按钮文字（出现即环境受阻信号）。 */
export const CHAT_ENV_ERROR_BUTTON_TEXT = '显示技术详情'

/** 聊天区文字 → 环境受阻信号（纯函数）。命中返回信号名与脱敏片段。 */
export function classifyChatEnvErrorText(text: string): Array<{ signal: string; snippet: string }> {
  if (!text) return []
  const hits: Array<{ signal: string; snippet: string }> = []
  for (const snippet of CHAT_ENV_ERROR_SNIPPETS) {
    if (text.includes(snippet)) hits.push({ signal: 'chat_typed_error', snippet })
  }
  if (text.includes(CHAT_ENV_ERROR_BUTTON_TEXT)) hits.push({ signal: 'chat_tech_details_button', snippet: CHAT_ENV_ERROR_BUTTON_TEXT })
  return hits
}

/** 实例诊断日志（diag.log）里 admin_request_failed 一行的形状。 */
export interface DiagFailureHit {
  ts: string | null
  event: string
  method: string | null
  path: string | null
  status: number | null
  error_code: string | null
}

/** 解析 diag.log 一行（纯函数）：不是 admin_request_failed 或解析不了 → null。 */
export function parseDiagFailureLine(rawLine: string): DiagFailureHit | null {
  if (!rawLine.includes('admin_request_failed')) return null
  try {
    const parsed = JSON.parse(rawLine) as Record<string, unknown>
    if (parsed.event !== 'admin_request_failed') return null
    return {
      ts: typeof parsed.ts === 'string' ? parsed.ts : null,
      event: 'admin_request_failed',
      method: typeof parsed.method === 'string' ? parsed.method : null,
      path: typeof parsed.pathTemplate === 'string' ? parsed.pathTemplate : null,
      status: typeof parsed.status === 'number' ? parsed.status : null,
      error_code: typeof parsed.errorCode === 'string' ? parsed.errorCode : null,
    }
  } catch {
    return null
  }
}

/**
 * 环境类 errorCode 白名单（N6/N14：精确匹配，不再用 `invalid|limit|session` 这类宽正则——
 * 它们会把产品性 4xx（如参数无效）也划成环境）。实测已见：myapps_service_unavailable
 * （预发发布接口确定性 500）、pprompt_signin_required（会话 401）。
 */
export const ENV_DIAG_ERROR_CODES: readonly string[] = [
  'myapps_service_unavailable',
  'service_unavailable',
  'admin_service_unavailable',
  'internal_service_error',
  'timeout',
  'request_timeout',
  'rate_limited',
  'pprompt_signin_required',
  'signin_required',
  'session_expired',
  'token_expired',
  'unauthorized',
  // R10：个人空间 402/积分类（实测 personal 模型 402 = POLO_INSUFFICIENT_CREDIT）。
  'POLO_INSUFFICIENT_CREDIT',
  'insufficient_credit',
  'insufficient_credits',
  'credit_exhausted',
  'quota_exceeded',
]

/**
 * diag 失败行是否环境受阻（纯函数，N6）：status ≥ 500（管理服务故障）或 errorCode 命中
 * 明确白名单（401/超时/限流类）。pathPattern 可选地把范围收窄到某类接口（如 myapps 发布）。
 */
export function isEnvClassDiagFailure(hit: DiagFailureHit, pathPattern?: RegExp): boolean {
  if (pathPattern && !(hit.path && pathPattern.test(hit.path))) return false
  if (hit.status !== null && hit.status >= 500) return true
  if (hit.error_code && ENV_DIAG_ERROR_CODES.includes(hit.error_code)) return true
  return false
}

/** 扫实例诊断日志：时间窗（[sinceIso, untilIso]）内新增的 admin_request_failed。 */
export function scanDiagFailures(
  diagPath: string,
  sinceIso: string,
  untilIso?: string,
  pathPattern?: RegExp,
): { read_ok: boolean; hits: DiagFailureHit[] } {
  let text: string
  try {
    text = readFileSync(diagPath, 'utf8')
  } catch {
    return { read_ok: false, hits: [] }
  }
  const sinceMs = new Date(sinceIso).getTime()
  const untilMs = untilIso ? new Date(untilIso).getTime() : Number.POSITIVE_INFINITY
  const hits: DiagFailureHit[] = []
  for (const line of text.split('\n')) {
    const hit = parseDiagFailureLine(line)
    if (!hit) continue
    if (!isEnvClassDiagFailure(hit, pathPattern)) continue
    const tsMs = hit.ts ? new Date(hit.ts).getTime() : Number.NaN
    if (Number.isFinite(tsMs) && (tsMs < sinceMs || tsMs > untilMs)) continue
    hits.push(hit)
  }
  return { read_ok: true, hits }
}

/** 会话日志里 API 错误信号的种类：合成助手消息 / 顶层 isApiErrorMessage。 */
export type SessionJsonlApiErrorKind = 'synthetic_assistant' | 'api_error_message'

/** 解析会话日志一行（纯函数）：命中返回信号种类，其余 null。 */
export function parseSessionJsonlApiErrorLine(rawLine: string): SessionJsonlApiErrorKind | null {
  if (!rawLine.trim()) return null
  try {
    const parsed = JSON.parse(rawLine) as Record<string, unknown>
    const message = parsed.message as Record<string, unknown> | undefined
    const synthetic = parsed.type === 'assistant' && message?.model === '<synthetic>'
    const apiError = parsed.isApiErrorMessage === true
    if (synthetic && apiError) return 'synthetic_assistant'
    if (synthetic) return 'synthetic_assistant'
    if (apiError) return 'api_error_message'
    return null
  } catch {
    return null
  }
}

export interface SessionJsonlApiErrorHit {
  file_tail: string
  kind: SessionJsonlApiErrorKind
  ts: string | null
}

/** 扫会话 jsonl：找合成助手消息与 isApiErrorMessage（每个文件只读末尾 maxBytes 字节）。 */
export function scanSessionJsonlForApiErrors(
  paths: string[],
  opts: { maxBytesPerFile?: number; sinceIso?: string; untilIso?: string } = {},
): { read_ok: boolean; hits: SessionJsonlApiErrorHit[] } {
  const maxBytesPerFile = opts.maxBytesPerFile ?? 4 * 1024 * 1024
  const sinceMs = opts.sinceIso ? new Date(opts.sinceIso).getTime() : null
  const untilMs = opts.untilIso ? new Date(opts.untilIso).getTime() : null
  const hits: SessionJsonlApiErrorHit[] = []
  let readOk = false
  for (const path of paths.slice(0, 8)) {
    let text: string
    try {
      const stat = statSync(path)
      const start = Math.max(0, stat.size - maxBytesPerFile)
      const buf = readFileSync(path)
      text = buf.subarray(start).toString('utf8')
      readOk = true
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const kind = parseSessionJsonlApiErrorLine(line)
      if (!kind) continue
      let ts: string | null = null
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        ts = typeof parsed.ts === 'string' ? parsed.ts : typeof parsed.timestamp === 'string' ? parsed.timestamp : null
      } catch { /* ts 取不到就算了 */ }
      // N14：按步骤时间窗过滤（窗口外历史轮次的合成消息不算本轮证据；时间取不到的行保守保留）。
      if (ts) {
        const tsMs = new Date(ts).getTime()
        if (Number.isFinite(tsMs)) {
          if (sinceMs !== null && tsMs < sinceMs) continue
          if (untilMs !== null && tsMs > untilMs) continue
        }
      }
      hits.push({ file_tail: path.slice(-80), kind, ts })
      if (hits.length >= 10) return { read_ok: readOk, hits }
    }
  }
  return { read_ok: readOk, hits }
}

export interface EnvFailureEvidence {
  env_blocked: boolean
  signals: string[]
  evidence: string[]
}

/**
 * 汇集一次失败步骤的环境受阻证据（聊天区类型化报错 + 会话日志合成/错误标记 +
 * 诊断日志新增 admin_request_failed）。命中任一 → env_blocked=true；全部证据脱敏。
 */
export async function collectEnvFailureEvidence(opts: {
  instanceDir: string
  sessionId: string | null
  sinceIso: string
  untilIso?: string
  chat?: ChatAreaProbeResult | null
}): Promise<EnvFailureEvidence> {
  const signals: string[] = []
  const evidence: string[] = []
  const chat = opts.chat ?? null
  if (chat?.read_ok && chat.text) {
    for (const hit of classifyChatEnvErrorText(chat.text)) {
      signals.push(hit.signal)
      evidence.push(`chat: ${hit.signal}「${redactSecrets(hit.snippet).slice(0, 80)}」`)
    }
  }
  if (opts.sessionId) {
    try {
      const found = await findSessionFiles(opts.instanceDir, opts.sessionId)
      const paths = [
        found.polo_jsonl,
        ...found.extras.map((extra) => extra.path),
      ].filter((path): path is string => Boolean(path))
      const scan = scanSessionJsonlForApiErrors(paths, { sinceIso: opts.sinceIso, untilIso: opts.untilIso })
      for (const hit of scan.hits) {
        const signal = hit.kind === 'synthetic_assistant' ? 'session_jsonl_synthetic_assistant' : 'session_jsonl_api_error'
        if (!signals.includes(signal)) signals.push(signal)
        evidence.push(`session_jsonl: ${hit.kind}（${redactSecrets(hit.ts ?? '?')} @ ${hit.file_tail}）`)
      }
    } catch { /* 会话文件找不到就跳过这一路证据 */ }
  }
  try {
    const diag = scanDiagFailures(join(opts.instanceDir, 'config', 'logs', 'diag.log'), opts.sinceIso, opts.untilIso)
    for (const hit of diag.hits.slice(0, 6)) {
      const signal = 'diag_admin_request_failed'
      if (!signals.includes(signal)) signals.push(signal)
      evidence.push(`diag: admin_request_failed ${redactSecrets(`${hit.method ?? '?'} ${hit.path ?? '?'} status=${hit.status ?? '?'} errorCode=${hit.error_code ?? '?'} ts=${hit.ts ?? '?'}`).slice(0, 160)}`)
    }
  } catch { /* 诊断日志读不到就跳过 */ }
  return { env_blocked: signals.length > 0, signals, evidence: evidence.map((line) => redactSecrets(line)) }
}

// ------------------------------------------------------------------ 首页导航与读数

/** 回首页并等「我的应用」分区落位（POO-393 U1 起顶栏常驻，一律走顶栏首页页签）。 */
export async function goHome(main: CdpSession, timeoutMs = 45_000): Promise<void> {
  const selector = SPACE_SELECTORS.homeTab
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await clickSelector(main, selector, 15_000)
      break
    } catch (error) {
      if (attempt === 2) throw error instanceof Error ? error : new CdpError(String(error))
      await sleep(1500)
    }
  }
  await waitFor(main, '首页「我的应用」分区或目录健康态', timeoutMs, `(() => {
    // POO-430 Fix-B：就绪标记改为目录健康态（「我的应用」分区 / 默认视图
    // strip 分区 / 展开视图工具栏）；home-apps-title 在 loading/失败相位下
    // 不再渲染，只作旧读数兜底保留。
    const ready = Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyApps)}))
      || Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeAppsStrip)}))
      || Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeDirectoryToolbar)}))
      || Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeAppsTitle)}))
    const splash = Boolean(document.querySelector('.z-splash'))
    return ready && !splash
  })()`, 600)
  // 首页会保留上次的滚动位置；回到顶部，保证分区读数与行点击都在视口逻辑内。
  // 注意不能用「文档第一个 [data-radix-scroll-area-viewport]」——那是左侧栏会话列表（实测）。
  await evaluate(main, `(() => {
    const main0 = document.querySelector(${JSON.stringify(CHAT_AREA_SELECTORS.mainScrollViewport)})
    if (main0) main0.scrollTop = 0
    window.scrollTo(0, 0)
    return true
  })()`).catch(() => undefined)
  await sleep(400)
  // 分区里还有空间行加载面：等它离开 loading（出错也要落位才能读 error 态）。
  await waitFor(main, '我的应用分区离开加载态', 20_000, `(() => {
    const section = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyApps)})
    if (!section) return true
    const loading = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyAppsLoading)})
    return !loading
  })()`, 600).catch(() => undefined)
  await sleep(800)
}

/**
 * 读「空间应用」目录行名（home-directory-app 的 h3）与分区标题。
 * read_ok=false 表示分区没渲染（标题不在）或 evaluate 抛错——空数组只有在 read_ok 时才是
 * 「目录确实为空」的证据（判定修复 M4：读失败返回空数组曾让撤回后空态误判通过）。
 */
export async function readDirectory(main: CdpSession): Promise<{ title: string | null; rows: string[]; read_ok: boolean }> {
  return evaluate<{ title: string | null; rows: string[] }>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const titleEl = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeAppsTitle)})
    const rows = Array.from(document.querySelectorAll(${JSON.stringify(SPACE_SELECTORS.directoryAppRow)})).map((card) => {
      const h3 = card.querySelector('h3')
      return h3 ? text(h3) : text(card).slice(0, 60)
    })
    return { title: titleEl ? text(titleEl) : null, rows }
  })()`).then((read) => ({ ...read, read_ok: read.title !== null }))
    .catch(() => ({ title: null, rows: [], read_ok: false }))
}

/**
 * 目录读数的稳定等待（目录加载有延迟，条目数量稳定后再读；M4）。
 * 读失败（分区没渲染）时继续等加载，直到稳定且 read_ok 或超时——超时仍失败如实返回 read_ok=false。
 */
export async function readDirectoryStable(main: CdpSession, timeoutMs = 15_000): Promise<{ title: string | null; rows: string[]; read_ok: boolean }> {
  return readStableInternal(
    () => readDirectory(main),
    timeoutMs,
    1200,
    (read) => read.read_ok,
  )
}

/** 读首页全部旅程事实（一次 evaluate；「我的应用」分区内的旧说法扫描一并做）。 */
export async function readHomeSpaceFacts(main: CdpSession): Promise<{
  directory: { title: string | null; rows: string[] }
  my_apps: {
    present: boolean
    title: string | null
    subtitle: string | null
    count_badge: string | null
    loading: boolean
    error: boolean
  }
  counts: { local: number; space: number }
  local_items: MyAppsReading['local_items']
  space_rows: MyAppsReading['space_rows']
  all_apps_entry: Array<{ tag: string; testid: string | null; text: string }>
  /** 旧说法扫描（限定「我的应用」分区，不再扫含用户内容的全文）。 */
  forbidden_scan: { read_ok: boolean; section_present: boolean; scope: string; matches: Array<{ word: string; context: string }> }
  forbidden_word_matches: Array<{ word: string; context: string }>
  current_space_label: string | null
}> {
  const reading = await evaluate<{
    directory: { title: string | null; rows: string[] }
    my_apps: MyAppsReading & { present: boolean }
    all_apps_entry: Array<{ tag: string; testid: string | null; text: string }>
    section_text: string | null
    current_space_label: string | null
  }>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const section = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyApps)})
    const titleEl = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyAppsTitle)})
    const countEl = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyAppsCount)})
    const subtitleEl = section ? section.querySelector('p') : null
    const localItems = section ? Array.from(section.querySelectorAll('[data-testid^="home-myapp-local-"]')).filter((el) => !/-(open|remove)-/.test(el.getAttribute('data-testid') || '')) : []
    const spaceRows = section ? Array.from(section.querySelectorAll(${JSON.stringify(SPACE_SELECTORS.homeMyAppCard)})) : []
    const dirTitleEl = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeAppsTitle)})
    const dirRows = Array.from(document.querySelectorAll(${JSON.stringify(SPACE_SELECTORS.directoryAppRow)})).map((card) => {
      const h3 = card.querySelector('h3')
      return h3 ? text(h3) : text(card).slice(0, 60)
    })
    const entries = []
    for (const el of document.querySelectorAll('button, a, [role="button"]')) {
      const t = text(el)
      if (t.includes(${JSON.stringify(SPACE_LABELS.allAppsEntry)}) && el.getBoundingClientRect().width > 0) {
        entries.push({ tag: el.tagName, testid: el.getAttribute('data-testid'), text: t.slice(0, 40) })
      }
    }
    const label = document.querySelector(${JSON.stringify(SPACE_SELECTORS.spaceCurrentLabel)})
    return {
      directory: { title: dirTitleEl ? text(dirTitleEl) : null, rows: dirRows },
      my_apps: {
        present: Boolean(section),
        title: titleEl ? text(titleEl) : null,
        subtitle: subtitleEl ? text(subtitleEl) : null,
        count_badge: countEl ? text(countEl) : null,
        loading: Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyAppsLoading)})),
        error: Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyAppsError)})),
        local_items: localItems.map((item) => ({
          testid: item.getAttribute('data-testid') || '',
          label: (() => { const h3 = item.querySelector('h3'); return h3 ? text(h3) : text(item).slice(0, 60) })(),
          badge_local: text(item).includes(${JSON.stringify(SPACE_LABELS.badgeLocal)}),
          buttons: Array.from(item.querySelectorAll('button')).map((b) => ({ text: text(b).slice(0, 20), testid: b.getAttribute('data-testid') || '' })),
        })),
        space_rows: spaceRows.map((row) => ({
          identity_key: row.getAttribute('data-identity-key'),
          name: (() => { const h3 = row.querySelector('h3'); return h3 ? text(h3) : '' })(),
          badge_saved: Boolean(row.querySelector('[data-testid^="home-myapp-badge-saved-"]')),
          publish_state: (() => {
            const badge = Array.from(row.querySelectorAll('span')).find((s) => {
              const id = s.getAttribute('data-testid') || ''
              return id.startsWith('home-myapp-badge-') && !id.startsWith('home-myapp-badge-saved-')
            })
            return badge ? text(badge) : null
          })(),
          buttons: Array.from(row.querySelectorAll('button')).map((b) => ({ text: text(b).slice(0, 20), testid: b.getAttribute('data-testid') || '' })),
        })),
      },
      all_apps_entry: entries,
      section_text: section ? ((section.innerText) || '') : null,
      current_space_label: label ? text(label) : null,
    }
  })()`).catch(() => null)
  if (!reading) {
    return {
      directory: { title: null, rows: [] },
      my_apps: { present: false, title: null, subtitle: null, count_badge: null, loading: false, error: false },
      counts: { local: 0, space: 0 },
      local_items: [],
      space_rows: [],
      all_apps_entry: [],
      forbidden_scan: { read_ok: false, section_present: false, scope: SPACE_SELECTORS.homeMyApps, matches: [] },
      forbidden_word_matches: [],
      current_space_label: null,
    }
  }
  // 旧说法扫描只看「我的应用」分区（M5）：全文里含用户内容，body 前 4000 字的扫法会误伤。
  const sectionPresent = reading.section_text !== null
  const forbidden = sectionPresent ? findForbiddenWordMatches(reading.section_text ?? '') : []
  return {
    directory: reading.directory,
    my_apps: {
      present: reading.my_apps.present,
      title: reading.my_apps.title,
      subtitle: reading.my_apps.subtitle,
      count_badge: reading.my_apps.count_badge,
      loading: reading.my_apps.loading,
      error: reading.my_apps.error,
    },
    counts: { local: reading.my_apps.local_items.length, space: reading.my_apps.space_rows.length },
    local_items: reading.my_apps.local_items,
    space_rows: reading.my_apps.space_rows,
    all_apps_entry: reading.all_apps_entry,
    forbidden_scan: {
      read_ok: reading.my_apps.present,
      section_present: sectionPresent,
      scope: SPACE_SELECTORS.homeMyApps,
      matches: forbidden,
    },
    forbidden_word_matches: forbidden,
    current_space_label: reading.current_space_label,
  }
}

/** 读 sonner 提示的当前文字（读一轮，不等待——等待由调用方轮询）。 */
export async function readToasts(main: CdpSession): Promise<Array<{ type: string | null; text: string }>> {
  return evaluate<Array<{ type: string | null; text: string }>>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    return Array.from(document.querySelectorAll(${JSON.stringify(SPACE_SELECTORS.toast)})).map((t) => ({
      type: t.getAttribute('data-type'),
      text: text(t).slice(0, 160),
    }))
  })()`).catch(() => [])
}

/**
 * 等一条含指定片段的 sonner 提示出现（发布/撤回的提示文字），返回全部提示快照。
 * 提示几秒后自动消失，所以轮询间隔要短。
 */
export async function waitForToastFragment(main: CdpSession, fragment: string, timeoutMs = 8000): Promise<{ toasts: Array<{ type: string | null; text: string }>; hit: string | null }> {
  const deadline = Date.now() + timeoutMs
  let toasts = await readToasts(main)
  for (;;) {
    const hit = toasts.find((t) => t.text.includes(fragment))?.text ?? null
    if (hit) return { toasts, hit }
    if (Date.now() >= deadline) return { toasts, hit: null }
    await sleep(400)
    toasts = await readToasts(main)
  }
}

// ------------------------------------------------------------------ 首页行操作

/** 本机应用 webview 载体的读数（矩形 + 可见性；WebTabLayer 常驻挂载，非激活页签 CSS 隐藏）。 */
export interface OpenCarrierReading {
  width: number
  height: number
  visible: boolean
}

/** 页内探针：读本应用 webview 载体（自包含，CDP 与单测共用）。
 * 同一应用可能有两个 webview：会话内嵌卡的（常驻挂载，卡片不在当前面时恒 0x0/隐藏）
 * 和顶层应用页签的（激活后非零）。querySelectorAll 逐个量矩形，取非零的那个；
 * 全零时如实报 0（发版构建实跑：先抓第一个会把隐藏的内嵌卡当成载体，误报
 * LOCAL_OPEN_CARRIER_NOT_VISIBLE）。 */
export function carrierProbe(doc: { querySelectorAll(selector: string): ArrayLike<ProbeElement & { getAttribute?(name: string): string | null }> }, srcNeedle: string): OpenCarrierReading | null {
  const list: Array<ProbeElement & { getAttribute?(name: string): string | null }> = Array.from(doc.querySelectorAll('webview') as ArrayLike<ProbeElement & { getAttribute?(name: string): string | null }>)
  let zero: OpenCarrierReading | null = null
  for (const w of list) {
    const src = w.getAttribute?.('src') ?? ''
    if (!src.includes(srcNeedle)) continue
    const r = w.getBoundingClientRect()
    const reading = { width: r.width, height: r.height, visible: r.width > 0 && r.height > 0 }
    if (reading.visible) return reading
    if (!zero) zero = reading
  }
  return zero
}

/** 「打开」证据的三态判定（R1，纯函数）。正向证据 = 页签激活翻转 + 载体非零 + guest 健康：
 * - 点击前本应用页签不存在（首次打开）或 data-active=false；点击后 data-active=true；
 * - 点击后本应用 webview 载体矩形非零（由零/隐藏变可见）；
 * - guest 目标可附着（webview 健在）。
 * 产品的 openAppTabAtom 对已有同 id 页签只激活不新开（且 WebTabLayer 常驻挂载 webview），
 * 所以「新 target」不再是判据——只作为观察字段 new_target_seen 如实记录。
 * - 页面没有 topbar-tab / 没有 data-app-id / 没有本应用页签 → not_run（构建/页签证据不足）；
 * - 点击前页签已是激活态 → not_run（点击没有产生可观察的激活变化，证据不成立）；
 * - 点击后页签仍未激活 / 载体不可见 → failed（产品问题）；
 * - guest 目标附着失败 → not_run（健康证据拿不到）。
 */
export interface LocalOpenEvidenceInput {
  tabs_before: TopbarTabReading[]
  tabs_after: TopbarTabReading[]
  carrier_before: OpenCarrierReading | null
  carrier_after: OpenCarrierReading | null
  guest_ok: boolean
  /** 观察字段：点击后是否出现了点击前不存在的该应用目标（不参与判定）。 */
  new_target_seen: boolean
  target_url_tail: string | null
  app_id: string
}

export interface LocalOpenEvidenceVerdict {
  passed: boolean
  not_run: boolean
  code?: string
  observed: string
  tab_active: boolean | null
  new_target_seen: boolean
}

export function judgeLocalOpenEvidence(input: LocalOpenEvidenceInput): LocalOpenEvidenceVerdict {
  // 本机应用页签的稳定标识是 data-app-id（= 启动器条目 id gen-ui-app-<appId>）；
  // data-tab-id 是随机的 webapp-<uuid>，不能拿来认应用（014c1e1a6 实测更正）。
  const expectedAppId = `gen-ui-app-${input.app_id}`
  const miss = (code: string, observed: string): LocalOpenEvidenceVerdict =>
    ({ passed: false, not_run: true, code, observed, tab_active: null, new_target_seen: input.new_target_seen })
  if (input.tabs_after.length === 0) {
    return miss('TOPBAR_TAB_MARKERS_MISSING', '页面上没有 [data-testid="topbar-tab"]：构建不带页签标识，页签激活证据拿不到')
  }
  const ownAfter = input.tabs_after.filter((tab) => tab.app_id === expectedAppId)
  if (ownAfter.length === 0) {
    const anyAppId = input.tabs_after.some((tab) => tab.app_id !== null)
    return miss(
      anyAppId ? 'TAB_ID_NOT_FOUND' : 'TOPBAR_TAB_APP_ID_MISSING',
      anyAppId
        ? `页签标识在（${input.tabs_after.length} 个 topbar-tab），但没有 data-app-id=${expectedAppId} 的页签`
        : '页签在但没有 data-app-id：构建不带页签应用标识，无法认应用页签',
    )
  }
  const ownBefore = input.tabs_before.filter((tab) => tab.app_id === expectedAppId)
  const activeAfter = ownAfter.some((tab) => tab.active)
  const activeBefore = ownBefore.some((tab) => tab.active)
  if (activeBefore) {
    // 点击前已是激活态：本次点击的激活效果不可观察，证据不成立（如实 not_run，不算产品失败）。
    return miss('LOCAL_OPEN_ALREADY_ACTIVE', '点击「打开」前本应用页签已是激活态（data-active=true）：点击没有产生可观察的激活变化，证据不成立')
  }
  if (!activeAfter) {
    return { passed: false, not_run: false, code: 'TAB_NOT_ACTIVE', observed: '点击后本应用页签仍不是当前页签（data-active=false）', tab_active: false, new_target_seen: input.new_target_seen }
  }
  const after = input.carrier_after
  // 顶层应用页签的载体是原生视图：DOM 里没有 <webview> 元素（探针返回 null 是常态，
  // 发版构建实跑确认），此时载体证据由 guest 目标健康接棒（能附着且健康 = 视图活着）。
  // DOM 探针真的读到 webview 时，才用矩形判可见性；读到 0x0/隐藏仍是产品失败。
  if (after !== null && !after.visible && !input.guest_ok) {
    return miss('LOCAL_OPEN_GUEST_UNHEALTHY', `页签已激活、载体矩形为零/隐藏（${after.width}x${after.height}），guest 目标也未附着成功（webview 健康证据拿不到）`)
  }
  if (after !== null && !after.visible) {
    return {
      passed: false,
      not_run: false,
      code: 'LOCAL_OPEN_CARRIER_NOT_VISIBLE',
      observed: `页签已激活，但载体矩形仍为零/隐藏（${after.width}x${after.height}）`,
      tab_active: true,
      new_target_seen: input.new_target_seen,
    }
  }
  if (!input.guest_ok) {
    return miss('LOCAL_OPEN_GUEST_UNHEALTHY', after === null
      ? '页签已激活（顶层应用页签载体为原生视图，DOM 无 webview 元素），但 guest 目标附着失败（健康证据拿不到）'
      : '页签已激活且载体可见，但 guest 目标附着失败（webview 健康证据拿不到）')
  }
  const transition = ownBefore.length > 0 ? `页签 data-active ${activeBefore ? 'true' : 'false'}→true` : '首次打开：新页签 data-active=true'
  const carrierText = after === null
    ? `载体=原生视图（DOM 无 webview 元素）；guest 目标健康`
    : `载体 ${input.carrier_before ? `${input.carrier_before.width}x${input.carrier_before.height}${input.carrier_before.visible ? '可见' : '隐藏'}` : '点击前不在'}→${after.width}x${after.height} 可见`
  return {
    passed: true,
    not_run: false,
    observed: `${transition}；${carrierText}；guest 附着成功${input.new_target_seen ? '；观察到新 webview 目标' : '；无新目标（已有页签被激活，openAppTabAtom 只激活不新开）'}`,
    tab_active: true,
    new_target_seen: input.new_target_seen,
  }
}

/** 读本应用 webview 载体矩形（CDP 侧一次性探针）。 */
async function readCarrier(main: CdpSession, appId: string): Promise<OpenCarrierReading | null> {
  const expression = `(() => {
    const doc = { querySelector: (sel) => document.querySelector(sel) }
    return (${carrierProbe.toString()})(doc, ${JSON.stringify(`/genui-apps/${appId}/index.html`)})
  })()`
  return evaluate<OpenCarrierReading | null>(main, expression).catch(() => null)
}

/**
 * 在首页打开本机项（R1）：点击前读页签与载体（激活态/矩形）→ 点 home-myapp-local-open-<itemId>
 * → 轮询等页签激活且载体可见 → 附着 guest 目标验证健康 → 截图。
 * 产品对已有页签只激活不新开，所以不再要求「新 target」；是否出现新目标只作观察字段。
 */
export async function openLocalApp(
  main: CdpSession,
  itemId: string,
  appId: string,
  stepDir: string,
  cdp: CdpClient,
): Promise<{ passed: boolean; not_run: boolean; code?: string; observed: string; target_url_tail: string | null; new_target_seen: boolean; tab_active: boolean | null }> {
  const tabsBefore = await readTopbarTabs(main)
  const carrierBefore = await readCarrier(main, appId)
  const beforeIds = new Set<string>()
  try {
    for (const target of await listTargets(cdp)) beforeIds.add(target.targetId)
  } catch { /* 观察字段拿不到基线不影响判定 */ }
  await clickRowButton(main, homeMyAppLocalButton(itemId, 'open'), 15_000)
  // 轮询等页签激活 + 载体可见（非激活页签的 webview 被 CSS 隐藏，激活后矩形变非零）。
  const deadline = Date.now() + 15_000
  let tabsAfter = await readTopbarTabs(main)
  let carrierAfter = await readCarrier(main, appId)
  const activated = (): boolean => {
    const expectedAppId = `gen-ui-app-${appId}`
    return tabsAfter.some((tab) => tab.app_id === expectedAppId && tab.active) && carrierAfter !== null && carrierAfter.visible
  }
  while (Date.now() < deadline && !activated()) {
    await sleep(600)
    tabsAfter = await readTopbarTabs(main)
    carrierAfter = await readCarrier(main, appId)
  }
  // guest 健康：附着本应用 webview 目标（顺带截图）。
  const attached = await attachAppTarget(cdp, appId, 10_000).catch(() => null)
  let urlTail: string | null = null
  if (attached) {
    urlTail = (attached.target.url || '').slice(-120)
    try {
      await screenshot(attached.session, join(stepDir, 'local-open-webview.png'))
    } catch { /* 应用本体截图失败不阻塞 */ }
    // flatten 会话共享同一条浏览器级连接：只 Detach 目标会话，绝不能 close 整条连接。
    await cdp.send('Target.detachFromTarget', {}, attached.session.sessionId).catch(() => undefined)
  }
  // 观察字段：是否出现点击前不存在的该应用目标。
  let newTargetSeen = false
  try {
    const targets = await listTargets(cdp)
    newTargetSeen = targets.some((t) => (t.url || '').includes(`/genui-apps/${appId}/index.html`) && !beforeIds.has(t.targetId))
  } catch { /* 观察字段拿不到就算了 */ }
  const verdict = judgeLocalOpenEvidence({
    tabs_before: tabsBefore,
    tabs_after: tabsAfter,
    carrier_before: carrierBefore,
    carrier_after: carrierAfter,
    guest_ok: attached !== null,
    new_target_seen: newTargetSeen,
    target_url_tail: urlTail,
    app_id: appId,
  })
  await sleep(1200)
  await screenshotTo(main, stepDir, 'local-open')
  return { passed: verdict.passed, not_run: verdict.not_run, code: verdict.code, observed: verdict.observed, target_url_tail: urlTail, new_target_seen: verdict.new_target_seen, tab_active: verdict.tab_active }
}

/** 把元素滚到可见再点（首页行按钮常在折叠线下；clickSelector 不滚动、被遮挡就放弃）。 */
export async function clickRowButton(main: CdpSession, selector: string, timeoutMs = 15_000): Promise<{ x: number; y: number }> {
  await evaluate(main, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (el) el.scrollIntoView({ block: 'center' })
    return Boolean(el)
  })()`).catch(() => undefined)
  await sleep(700)
  return clickSelector(main, selector, timeoutMs)
}

/** 首页对话框的确认按钮（本机移除走通用 confirm-dialog，发布走专用 action）。 */
async function clickDialogConfirm(main: CdpSession, selector: string, timeoutMs = 12_000): Promise<void> {
  await clickSelector(main, selector, timeoutMs)
  await sleep(600)
}

/**
 * 移除确认框的点击门控（L2，纯函数）：只有「标题以「移除」前缀开头且包含本项名」的
 * 确认框才点——产品的本机移除是直接调用（HomePage removeApp，无确认框），页面上出现的
 * confirm-dialog 可能属于别的流程（如发布确认），见到任意 confirm-dialog-action 就点会误触。
 */
export function shouldClickRemoveConfirm(confirmTitle: string | null, label: string | null): boolean {
  if (!confirmTitle || confirmTitle === '(对话框在，标题没读到)') return false
  if (!confirmTitle.startsWith(SPACE_LABELS.removeConfirmTitlePrefix)) return false
  if (label && !confirmTitle.includes(label)) return false
  return true
}

/**
 * 移除本机项：点行内「移除」→ 若 3 秒内出现确认对话框，按标题核对是「移除 <本项名>」
 * 才点确认（产品的 removeApp 是直接移除，通常不出现确认框；出现别的对话框不点，如实记录）
 * → 等行消失。返回移除前后的分区读数供计数核对。
 */
export async function removeLocalApp(
  main: CdpSession,
  itemId: string,
  stepDir: string,
  opts: { label?: string | null } = {},
): Promise<{ passed: boolean; confirm_shown: boolean; confirm_clicked: boolean; confirm_title_mismatch: boolean; before: MyAppsReading['local_items']; after: MyAppsReading['local_items']; count_before: string | null; count_after: string | null; confirm_title: string | null }> {
  const before = (await readHomeSpaceFacts(main)).local_items
  const countBefore = (await readHomeSpaceFacts(main)).my_apps.count_badge
  await clickRowButton(main, homeMyAppLocalButton(itemId, 'remove'), 15_000)
  // 确认对话框（confirm-dialog）3 秒内出现就读标题；不出现视为该入口无确认（记录事实）。
  let confirmTitle: string | null = null
  let confirmShown = false
  for (let i = 0; i < 6; i++) {
    const title = await evaluate<string | null>(main, `(() => {
      const action = document.querySelector(${JSON.stringify(SPACE_SELECTORS.confirmDialogAction)})
      if (!action) return null
      const dialog = action.closest('[role="dialog"], [role="alertdialog"]')
      const titleEl = dialog ? dialog.querySelector('h2, [data-testid$="-title"], h3') : null
      return titleEl ? ((titleEl.textContent) || '').replace(/\\s+/g, ' ').trim().slice(0, 120) : '(对话框在，标题没读到)'
    })()`).catch(() => null)
    if (title !== null) {
      confirmShown = true
      confirmTitle = title
      break
    }
    await sleep(500)
  }
  await screenshotTo(main, stepDir, 'remove-confirm')
  const confirmClicked = confirmShown && shouldClickRemoveConfirm(confirmTitle, opts.label ?? null)
  const confirmTitleMismatch = confirmShown && !confirmClicked
  if (confirmClicked) await clickDialogConfirm(main, SPACE_SELECTORS.confirmDialogAction)
  // 等行真的消失（列表本地态更新通常立即，给 8 秒余量）。
  const gone = await waitFor(main, '本机项从列表消失', 8000, `!document.querySelector(${JSON.stringify(homeMyAppLocalButton(itemId, 'open'))})`, 400).catch(() => false)
  const after = (await readHomeSpaceFacts(main)).local_items
  const countAfter = (await readHomeSpaceFacts(main)).my_apps.count_badge
  await screenshotTo(main, stepDir, 'removed')
  return { passed: Boolean(gone), confirm_shown: confirmShown, confirm_clicked: confirmClicked, confirm_title_mismatch: confirmTitleMismatch, before, after, count_before: countBefore, count_after: countAfter, confirm_title: confirmTitle }
}

/**
 * 发布一个空间保存行：点行内「发布到本空间」→ 等专用确认对话框 → 点「发布」→
 * 读提示文字 → 等徽标翻成「已发布」。
 */
export async function publishSpaceApp(
  main: CdpSession,
  appId: string,
  appName: string,
  stepDir: string,
): Promise<{ passed: boolean; toast: string | null; badge_after: string | null; confirm_title: string | null }> {
  await clickRowButton(main, homeMyAppRowButton(appId, 'publish'), 15_000)
  const title = await evaluate<string | null>(main, `(() => {
    const el = document.querySelector(${JSON.stringify(SPACE_SELECTORS.publishConfirmTitle)})
    return el ? ((el.textContent) || '').replace(/\\s+/g, ' ').trim().slice(0, 120) : null
  })()`).catch(() => null)
  await screenshotTo(main, stepDir, 'publish-confirm')
  await clickDialogConfirm(main, SPACE_SELECTORS.publishConfirmAction)
  // 提示文字：发布成功 toast 是「「<名称>」已发布到本空间的应用目录。」
  const toast = await waitForToastFragment(main, appName.slice(0, 8), 8000)
  // 徽标翻面：未发布 → 已发布（等 15 秒，中间有 admin 往返）。
  const badgeAfter = await waitFor<string | null>(main, '发布徽标翻成已发布', 15_000, `(() => {
    const badge = document.querySelector(${JSON.stringify(homeMyAppBadge(appId))})
    if (!badge) return null
    const t = ((badge.textContent) || '').replace(/\\s+/g, ' ').trim()
    return t === ${JSON.stringify(SPACE_LABELS.badgePublished)} ? t : null
  })()`, 800).catch(() => null)
  await screenshotTo(main, stepDir, 'published')
  const toastText = (toast.hit ?? toast.toasts.map((t) => t.text).join(' | ')) || null
  return { passed: badgeAfter === SPACE_LABELS.badgePublished, toast: toastText, badge_after: badgeAfter, confirm_title: title }
}

/** 撤回一个已发布行：点「撤回发布」→ 读提示 → 等徽标翻回「未发布」。 */
export async function withdrawSpaceApp(
  main: CdpSession,
  appId: string,
  stepDir: string,
): Promise<{ passed: boolean; toast: string | null; badge_after: string | null }> {
  await clickRowButton(main, homeMyAppRowButton(appId, 'withdraw'), 15_000)
  const toast = await waitForToastFragment(main, '撤回', 8000)
  const badgeAfter = await waitFor<string | null>(main, '发布徽标翻回未发布', 15_000, `(() => {
    const badge = document.querySelector(${JSON.stringify(homeMyAppBadge(appId))})
    if (!badge) return null
    const t = ((badge.textContent) || '').replace(/\\s+/g, ' ').trim()
    return t === ${JSON.stringify(SPACE_LABELS.badgeUnpublished)} ? t : null
  })()`, 800).catch(() => null)
  await screenshotTo(main, stepDir, 'withdrawn')
  const toastText = (toast.hit ?? toast.toasts.map((t) => t.text).join(' | ')) || null
  return { passed: badgeAfter === SPACE_LABELS.badgeUnpublished, toast: toastText, badge_after: badgeAfter }
}

// ------------------------------------------------------------------ 顶栏页签（保存动作会切走，需要切回来）

export interface TopbarTabReading {
  text: string
  active: boolean
  /** 页签 id（data-tab-id）：本机应用页签是随机 `webapp-<uuid>`，空间应用页签前缀 `product-space-app-`。 */
  tab_id: string | null
  /** 页签上的应用条目 id（data-app-id）：本机应用 = `gen-ui-app-<appId>`（稳定标识）；其余为 null。 */
  app_id: string | null
  tab_type: string | null
  /** 标识来源：topbar-tab（新构建的 data-testid 标识）或 legacy-class（旧构建类名兜底）。 */
  source: 'topbar-tab' | 'legacy-class'
}

/** 最小 DOM 形状专用探针：读顶栏页签（自包含，CDP 与单测共用）。 */
export function topbarTabsProbe(
  doc: ProbeDocument & { querySelector(selector: string): ProbeElement | null },
  cfg: { tabSelector: string; topbarSelector: string; legacySelector: string },
): Array<{ text: string; active: boolean; tab_id: string | null; app_id: string | null; tab_type: string | null; source: 'topbar-tab' | 'legacy-class' }> {
  const text = (el: ProbeElement): string => ((el.textContent || '')).replace(/\s+/g, ' ').trim()
  const tabs: Array<{ text: string; active: boolean; tab_id: string | null; app_id: string | null; tab_type: string | null; source: 'topbar-tab' | 'legacy-class' }> = []
  const tabEls = Array.from(doc.querySelectorAll(cfg.tabSelector))
  if (tabEls.length > 0) {
    for (const el of tabEls) {
      tabs.push({
        text: text(el).slice(0, 40),
        active: el.getAttribute?.('data-active') === 'true',
        tab_id: el.getAttribute?.('data-tab-id') ?? null,
        app_id: el.getAttribute?.('data-app-id') ?? null,
        tab_type: el.getAttribute?.('data-tab-type') ?? null,
        source: 'topbar-tab',
      })
    }
    return tabs
  }
  // 旧构建兜底：group/tab 容器 + 活跃态类名双信号（client-material-card 且 shadow-minimal；
  // 单看类名很脆，两者同时在场才判活跃）。
  const topbar = doc.querySelector(cfg.topbarSelector)
  if (!topbar || !topbar.querySelectorAll) return []
  for (const el of Array.from(topbar.querySelectorAll(cfg.legacySelector))) {
    const className = String(el.className || '')
    tabs.push({
      text: text(el).slice(0, 40),
      active: className.includes('client-material-card') && className.includes('shadow-minimal'),
      tab_id: el.getAttribute?.('data-tab-id') ?? null,
      app_id: el.getAttribute?.('data-app-id') ?? null,
      tab_type: el.getAttribute?.('data-tab-type') ?? null,
      source: 'legacy-class',
    })
  }
  return tabs
}

/**
 * 读顶栏页签条。首选 `[data-testid="topbar-tab"]`（带 data-tab-id/data-app-id/data-tab-type/
 * data-active，dev@014c1e1a6 起）；一个都没有时退回旧构建的 group/tab 类名探针；两者都
 * 读不到返回空数组（调用方对「需要页签身份」的证据记 not_run 并写明「构建不带页签标识」）。
 */
export async function readTopbarTabs(main: CdpSession): Promise<TopbarTabReading[]> {
  const cfg = { tabSelector: '[data-testid="topbar-tab"]', topbarSelector: '[data-testid="app-topbar"]', legacySelector: '[class*="group/tab"]' }
  const expression = `(() => {
    const doc = {
      querySelectorAll: (sel) => document.querySelectorAll(sel),
      querySelector: (sel) => document.querySelector(sel),
    }
    return (${topbarTabsProbe.toString()})(doc, ${JSON.stringify(cfg)})
  })()`
  return evaluate<TopbarTabReading[]>(main, expression).catch(() => [])
}

/** 页签元素访问器的最小形状（真 DOM 与假 DOM 都满足）。 */
interface ClickableProbeElement extends ProbeElement {
  getAttribute?(name: string): string | null
  className?: string
  contains?(other: unknown): boolean
}

/** 按标题把顶栏页签点活（真实点击可见中心；topbar-tab 标识优先，旧类名兜底）。返回是否点到。 */
export async function activateTabByTitle(main: CdpSession, title: string, timeoutMs = 15_000): Promise<boolean> {
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const candidates = [
      ...Array.from(document.querySelectorAll('[data-testid="topbar-tab"]')),
      ...Array.from((document.querySelector('[data-testid="app-topbar"]') || document).querySelectorAll('[class*="group/tab"]')),
    ]
    for (const el of candidates) {
      if (!text(el).includes(${JSON.stringify(title)})) continue
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const hit = document.elementFromPoint(r.x + Math.min(r.width / 2, 60), r.y + r.height / 2)
      if (!hit) continue
      return { x: r.x + Math.min(r.width / 2, 60), y: r.y + r.height / 2 }
    }
    return null
  })()`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await evaluate<{ x: number; y: number } | null>(main, finder).catch(() => null)
    if (found) {
      await clickAt(main, found.x, found.y)
      await sleep(1200)
      return true
    }
    if (Date.now() >= deadline) return false
    await sleep(500)
  }
}

/**
 * 保存到本机把应用页签切到前台之后，回到对话所在的页签：找顶栏里「非首页、非当前活跃」
 * 的第一个页签（就是项目页签）点回去。找不到（没有发生切换）返回 false，调用方照常继续。
 */
export async function backToConversationTab(main: CdpSession): Promise<{ switched: boolean; tabs: TopbarTabReading[] }> {
  const tabs = await readTopbarTabs(main)
  const candidate = tabs.find((tab) => tab.text.length > 0 && tab.text !== '首页' && !tab.active)
  if (!candidate) return { switched: false, tabs }
  const switched = await activateTabByTitle(main, candidate.text)
  return { switched, tabs }
}

// ------------------------------------------------------------------ 空间切换

/**
 * 空间条目的 CSS 选择器（纯函数，Node 侧构造——不能用页面里的 CSS.escape）。
 * 名字按 CSS 属性选择器的转义规则手写：值用双引号包起，双引号与反斜杠前加反斜杠，
 * 其余字符（含全角括号等 CJK 标点）在带引号的属性值里都是字面量。
 */
export function spaceItemSelector(kind: 'personal' | 'enterprise', name?: string): string {
  const escaped = name === undefined ? '' : `"${name.replace(/[\\"]/g, (ch) => `\\${ch}`)}"`
  return `${SPACE_SELECTORS.spaceItem}[data-space-kind="${kind}"]${name === undefined ? '' : `[data-space-name=${escaped}]`}`
}

/** 焦点条目是否就是目标空间（M7 的回车门控；纯函数）。name 未指明时只按 kind。 */
export function focusMatchesSpaceItem(
  focusedKind: string | null,
  focusedName: string | null,
  wantKind: 'personal' | 'enterprise',
  wantName?: string,
): boolean {
  if (focusedKind !== wantKind) return false
  if (wantName && focusedName !== wantName) return false
  return true
}

/**
 * 账号菜单 → 「切换空间」子菜单 → 点指定空间条目（data-space-kind 精确、可选名字）。
 * 返回切换后的当前空间标签文字。
 */
export async function switchProductSpace(
  main: CdpSession,
  kind: 'personal' | 'enterprise',
  name?: string,
  timeoutMs = 45_000,
): Promise<{ passed: boolean; current_label: string | null; item_seen: Array<{ kind: string | null; name: string | null; active: string | null }> }> {
  // 页内合成指针序列（协调者在终版构建验证过两遍；CDP 真实鼠标点条目只会收起菜单）：
  // pointermove → pointerdown(buttons:1) → mousedown → pointerup(buttons:0) → mouseup → click()。
  // 账号菜单是开关语义：条目已在就不按账号按钮，否则会把菜单关掉。
  const pressed = await evaluate<boolean>(main, `(() => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim()
    const press = (el) => {
      if (!el) return false
      const o = { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window }
      el.dispatchEvent(new PointerEvent('pointermove', o))
      el.dispatchEvent(new PointerEvent('pointerdown', { ...o, buttons: 1 }))
      el.dispatchEvent(new MouseEvent('mousedown', { ...o, buttons: 1 }))
      el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }))
      el.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }))
      el.click()
      return true
    }
    const wantKind = ${JSON.stringify(kind)}
    const wantName = ${JSON.stringify(name ?? null)}
    const steps = []
    if (!document.querySelector('[data-testid="product-space-item"]')) {
      if (!press(document.querySelector('[data-testid="topbar-account"]'))) return false
      steps.push('account')
      return sleep(800).then(() => {
        if (!press(document.querySelector('[data-testid="product-space-switcher"]'))) return false
        steps.push('switcher')
        return sleep(800).then(() => {
          const target = Array.from(document.querySelectorAll('[data-testid="product-space-item"]')).find((el) =>
            el.getAttribute('data-space-kind') === wantKind && (!wantName || el.getAttribute('data-space-name') === wantName))
          if (!target) return false
          steps.push('item')
          press(target)
          return sleep(400).then(() => true)
        })
      })
    }
    return Promise.resolve(true)
  })()`).catch(() => false)
  void pressed

  const seen = await evaluate<Array<{ kind: string | null; name: string | null; active: string | null }>>(main, `(() => {
    return Array.from(document.querySelectorAll(${JSON.stringify(SPACE_SELECTORS.spaceItem)})).map((el) => ({
      kind: el.getAttribute('data-space-kind'),
      name: el.getAttribute('data-space-name'),
      active: el.getAttribute('data-active'),
    }))
  })()`).catch(() => [])

  // 等切换生效：当前空间标签变成目标（企业空间名带后缀，用 includes）。
  const want = name ?? null
  const label = await waitFor<string | null>(main, '空间切换后的当前空间标签', timeoutMs, `(() => {
    const el = document.querySelector(${JSON.stringify(SPACE_SELECTORS.spaceCurrentLabel)})
    if (!el) return null
    const t = ((el.textContent) || '').replace(/\s+/g, ' ').trim()
    if (!t) return null
    ${want ? `return t.includes(${JSON.stringify(want)}) ? t : null` : 'return t'}
  })()`, 800).catch(() => null)
  if (label) return { passed: true, current_label: label, item_seen: seen }

  // 兜底：键盘导航（在 975 实测成功过一次：Down 走到「切换空间」→ Right 开子菜单 →
  // Down 按 data-space-* 找条目 → Enter）。先收掉可能残留的菜单再走。
  for (let i = 0; i < 3; i++) {
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, main.sessionId)
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, main.sessionId)
    await sleep(250)
  }
  const key = async (key: string, code: string, vk: number): Promise<void> => {
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk }, main.sessionId)
    await main.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }, main.sessionId)
    await sleep(350)
  }
  await clickSelector(main, SPACE_SELECTORS.accountMenu, 15_000)
  await sleep(600)
  for (let i = 0; i < 10; i++) {
    const focusedText = await evaluate<string>(main, `((document.activeElement && document.activeElement.textContent) || '').trim()`).catch(() => '')
    if (focusedText.includes('切换空间')) break
    await key('ArrowDown', 'ArrowDown', 40)
  }
  const itemsOpen = await evaluate<number>(main, `document.querySelectorAll(${JSON.stringify(SPACE_SELECTORS.spaceItem)}).length`).catch(() => 0)
  if (itemsOpen === 0) await key('ArrowRight', 'ArrowRight', 39)
  await sleep(600)
  // 键盘兜底的回车门控（M7）：只有焦点条目的 kind/name 与目标匹配时才 Enter——
  // 不匹配就无条件回车会把错误的空间切上。
  let itemMatched = false
  for (let i = 0; i < 10; i++) {
    const focusedKind = await evaluate<string | null>(main, `((document.activeElement && document.activeElement.getAttribute('data-space-kind')) || null)`).catch(() => null)
    const focusedName = await evaluate<string | null>(main, `((document.activeElement && document.activeElement.getAttribute('data-space-name')) || null)`).catch(() => null)
    if (focusMatchesSpaceItem(focusedKind, focusedName, kind, name)) {
      itemMatched = true
      break
    }
    await key('ArrowDown', 'ArrowDown', 40)
  }
  if (itemMatched) await key('Enter', 'Enter', 13)
  else info(`键盘兜底没走到目标空间条目（kind=${kind}，name=${name ?? '任意'}），不按回车`)
  const labelByKeyboard = await waitFor<string | null>(main, '空间切换后的当前空间标签（键盘兜底）', timeoutMs, `(() => {
    const el = document.querySelector(${JSON.stringify(SPACE_SELECTORS.spaceCurrentLabel)})
    if (!el) return null
    const t = ((el.textContent) || '').replace(/\s+/g, ' ').trim()
    if (!t) return null
    ${want ? `return t.includes(${JSON.stringify(want)}) ? t : null` : 'return t'}
  })()`, 800).catch(() => null)
  return { passed: Boolean(labelByKeyboard), current_label: labelByKeyboard, item_seen: seen }
}

// ------------------------------------------------------------------ 会话输入框网关（余额等横幅）

export interface ComposerGateReading {
  composer_present: boolean
  /** 输入框位置出现余额/充值类横幅时为 true（POLO_INSUFFICIENT_CREDIT 等 402 面）。 */
  credit_banner: boolean
  banner_text: string | null
  banner_actions: string[]
}

/** 读会话输入框区有没有被「余额不足」类横幅取代（有横幅就发不了消息，模型轮次记 not_run）。 */
export async function readComposerGate(main: CdpSession): Promise<ComposerGateReading> {
  return evaluate<ComposerGateReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim()
    const composer = document.querySelector(${JSON.stringify(SPACE_SELECTORS.composer)})
    const body = document.body.innerText || ''
    const credit = body.includes('余额不足')
    let bannerText = null
    const actions = []
    if (credit) {
      const idx = body.indexOf('余额不足')
      bannerText = body.slice(Math.max(0, idx - 20), idx + 40).replace(/\s+/g, ' ')
      for (const b of document.querySelectorAll('button')) {
        const t = text(b)
        if ((t === '去充值' || t === '刷新') && b.getBoundingClientRect().width > 0) actions.push(t)
      }
    }
    return { composer_present: Boolean(composer), credit_banner: credit, banner_text: bannerText, banner_actions: actions }
  })()`).catch(() => ({ composer_present: false, credit_banner: false, banner_text: null, banner_actions: [] }))
}

// ------------------------------------------------------------------ 全部空间应用入口

/**
 * 点首页「全部空间应用」入口 → 读页面标题（#all-apps-heading）→ 点「返回首页」回来。
 * 入口缺失时如实返回 entry_found=false（本构建可能没有这个功能面）。
 */
export async function openAllAppsPage(main: CdpSession, stepDir: string): Promise<{ entry_found: boolean; page_title: string | null }> {
  const found = await evaluate<{ x: number; y: number } | null>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    for (const el of document.querySelectorAll('button, a, [role="button"]')) {
      if (!text(el).includes(${JSON.stringify(SPACE_LABELS.allAppsEntry)})) continue
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      if (hit && (el.contains(hit) || hit.contains(el))) return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    }
    return null
  })()`).catch(() => null)
  if (!found) return { entry_found: false, page_title: null }
  await clickAt(main, found.x, found.y)
  const title = await waitFor<string | null>(main, '全部空间应用页标题', 15_000, `(() => {
    const el = document.querySelector(${JSON.stringify(SPACE_SELECTORS.allAppsHeading)}) || document.querySelector(${JSON.stringify(SPACE_SELECTORS.allAppsView)} + ' h1')
    return el ? ((el.textContent) || '').replace(/\\s+/g, ' ').trim() : null
  })()`, 500).catch(() => null)
  await sleep(800)
  await screenshotTo(main, stepDir, 'all-apps')
  // 回首页（入口页有自己的返回首页按钮）。
  await clickSelector(main, SPACE_SELECTORS.allAppsBack, 10_000).catch(() => undefined)
  await sleep(1200)
  return { entry_found: true, page_title: title }
}

// ------------------------------------------------------------------ 会话与应用卡片操作

/** 在侧栏点开已有会话（data-session-id 定位），等输入框就绪。 */
export async function openExistingSession(main: CdpSession, sessionId: string, timeoutMs = 30_000): Promise<void> {
  const finder = `(() => {
    const row = document.querySelector(${JSON.stringify(sessionRowSelector(sessionId))})
    if (!row) return false
    const r = row.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  })()`
  // 会话列表可能在 Polo 页签里：先回 Polo 页签（顶栏首页页签是 home；会话列表是默认页签）。
  const clickable = await waitFor(main, `侧栏出现会话 ${sessionId}`, timeoutMs, finder, 600).catch(() => false)
  if (!clickable) throw new LiveAdminError('SESSION_ROW_NOT_FOUND', `侧栏里没有会话 ${sessionId}（先回会话列表页签再跑）`, 1)
  await clickSelector(main, sessionRowSelector(sessionId), 10_000)
  await waitFor(main, '会话输入框', timeoutMs, `Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.composer)}))`, 500)
  await sleep(1000)
}

/**
 * 点会话里某个应用卡片的按钮（按钮无 testid）：从带该 appId 的 genui webview 向上
 * 找卡片容器，按精确文字找按钮，点它的可见中心。按钮在折叠线以下时先 scrollIntoView
 * 再点（会话盘面只挂载可见轮次，第二张卡的按钮常在视口外）。
 * 兜底（opts.excludeWithButtons）：应用文件被挪走时卡片的 webview 加载失败不渲染，
 * 从 webview 出发的定位会失效——退化为「含目标按钮、但不含排除按钮（如同名入口的
 * 另一张卡）」的卡片容器。返回按钮文字。
 */
export async function clickGenuiCardButton(
  main: CdpSession,
  appId: string,
  buttonText: string,
  timeoutMs = 20_000,
  opts: { excludeWithButtons?: readonly string[] } = {},
): Promise<{ clicked: boolean; text: string | null }> {
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const tryClick = (b) => {
      const r = b.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      if (r.top < 0 || r.bottom > (window.innerHeight || 800)) { b.scrollIntoView({ block: 'center' }); return 'scrolled' }
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      const covered = !(hit === b || b.contains(hit) || (hit && hit.contains(b)))
      if (covered) return null
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, t: text(b).slice(0, 40) }
    }
    for (const w of document.querySelectorAll('webview')) {
      const src = w.getAttribute('src') || ''
      if (!src.includes('/genui-apps/${appId}/index.html')) continue
      let el = w.parentElement
      for (let i = 0; i < 6 && el; i++) {
        for (const b of el.querySelectorAll('button')) {
          if (text(b) !== ${JSON.stringify(buttonText)}) continue
          const out = tryClick(b)
          if (out) return out
        }
        el = el.parentElement
      }
    }
    const excluded = new Set(${JSON.stringify(opts.excludeWithButtons ?? [])})
    if (excluded.size > 0) {
      for (const b of document.querySelectorAll('button')) {
        if (text(b) !== ${JSON.stringify(buttonText)}) continue
        let container = b.parentElement
        for (let i = 0; i < 6 && container; i++) {
          const containerButtons = Array.from(container.querySelectorAll('button')).map((x) => text(x))
          if (containerButtons.some((t) => excluded.has(t))) break
          const out = tryClick(b)
          if (out) return out
          container = container.parentElement
        }
      }
    }
    return null
  })()`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await evaluate<{ x: number; y: number; t: string } | 'scrolled' | null>(main, finder).catch(() => null)
    if (found && found !== 'scrolled') {
      await sleep(400)
      await clickAt(main, found.x, found.y)
      return { clicked: true, text: found.t }
    }
    if (Date.now() >= deadline) return { clicked: false, text: null }
    await sleep(600)
  }
}

/**
 * 页内探针：从卡片标题锚点向上找带目标按钮的容器（自包含，CDP 与单测共用）。
 * 约束（M6）：容器文字必须含本卡标题、且不含任何一个排除标题（另一张卡的标题）——
 * 走太高走到把两张卡都包进去的容器时，宁可放弃也不点（会打到别的卡）。
 * 返回：坐标命中 / 'scrolled'（需要滚动）/ null（没找到）/ { ambiguous: true }（容器约束不满足）。
 */
export function findCardButtonByTitleAnchor(
  doc: { querySelectorAll(selector: string): ArrayLike<ProbeElement & { parentElement: ProbeElement | null }> },
  cfg: { cardTitle: string; buttonText: string; excludeTitles: string[]; viewportHeight: number },
): { x: number; y: number; t: string } | 'scrolled' | null | { ambiguous: true } {
  const text = (el: ProbeElement): string => ((el.textContent || '')).replace(/\s+/g, ' ').trim()
  const title = cfg.cardTitle
  if (!title) return null
  const excludes = cfg.excludeTitles.filter((t) => t && t.length > 0)
  const anchors = Array.from(doc.querySelectorAll('span, h3')).filter((el) => text(el) === title && el.getBoundingClientRect().width > 0)
  for (const span of anchors) {
    let el: ProbeElement | null = span.parentElement
    for (let i = 0; i < 8 && el; i++) {
      const container = el as ProbeElement & { querySelectorAll(selector: string): ArrayLike<ProbeElement>; parentElement: ProbeElement | null }
      const btn = Array.from(container.querySelectorAll('button')).find((b) => text(b) === cfg.buttonText)
      if (btn) {
        const containerText = text(container)
        const hasTitle = containerText.includes(title)
        const hasExcluded = excludes.some((t) => containerText.includes(t))
        if (!hasTitle || hasExcluded) return { ambiguous: true }
        // N5/R2：排除标题可能为空（应用卡标题常是空串），且 loadFailed 的卡渲染
        // 「此应用无法加载。」div 而非 webview——结构化判歧义不依赖 webview 数：
        // 容器一旦装下两张卡的标志（>1 个 webview，或 ≥2 个「保存到本机/取消保存到本机」
        // 按钮——每张卡根各有一个，loadFailed 形态也在），或含另一张卡的标题锚点、
        // 或 ≥2 个本卡标题锚点，即 ambiguous，不点。
        if (container.querySelectorAll) {
          if (container.querySelectorAll('webview').length > 1) return { ambiguous: true }
          const deviceButtons = Array.from(container.querySelectorAll('button')).map(text)
            .filter((t) => /保存到本机|取消保存到本机/.test(t)).length
          if (deviceButtons > 1) return { ambiguous: true }
          const anchorTexts = Array.from(container.querySelectorAll('span, h3')).map(text)
          if (anchorTexts.filter((t) => t === title).length > 1) return { ambiguous: true }
          if (excludes.some((t) => anchorTexts.includes(t))) return { ambiguous: true }
        }
        const r = btn.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        if (r.top < 0 || r.bottom > (cfg.viewportHeight || 800)) return 'scrolled'
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, t: text(btn).slice(0, 40) }
      }
      el = container.parentElement
    }
  }
  return null
}

/**
 * 按卡片标题点按钮（无 webview 时的可靠圈定）：应用文件被挪走后卡片的 webview 不渲染，
 * appId 圈定与「排除另一张卡的按钮」都可能失真（实测会把同名动作点到第一张卡上）。
 * 按卡片头部标题圈定，并要求容器含本卡标题、不含排除标题（M6）——容器分不清两张卡就
 * 不点（返回 clicked:false 并带 ambiguous 标记）。
 */
export async function clickGenuiCardButtonByTitle(
  main: CdpSession,
  cardTitle: string,
  buttonText: string,
  timeoutMs = 20_000,
  opts: { excludeTitles?: string[] } = {},
): Promise<{ clicked: boolean; text: string | null; ambiguous: boolean }> {
  // viewportHeight 用页面真实值：序列化时放占位 0，再把该键替换成 window.innerHeight 表达式。
  const expression = `(() => {
    const doc = { querySelectorAll: (sel) => document.querySelectorAll(sel) }
    return (${findCardButtonByTitleAnchor.toString()})(doc, ${JSON.stringify({ cardTitle, buttonText, excludeTitles: opts.excludeTitles ?? [], viewportHeight: 0 })})
  })()`.replace('"viewportHeight":0', '"viewportHeight":(window.innerHeight||800)')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await evaluate<{ x: number; y: number; t: string } | 'scrolled' | 'ambiguous' | null>(main, expression).catch(() => null)
    if (found === 'ambiguous') return { clicked: false, text: null, ambiguous: true }
    if (found && found !== 'scrolled') {
      await sleep(400)
      await clickAt(main, found.x, found.y)
      return { clicked: true, text: found.t, ambiguous: false }
    }
    if (Date.now() >= deadline) return { clicked: false, text: null, ambiguous: false }
    await sleep(600)
  }
}

/**
 * 读会话里某个应用卡片的按钮列与内联错误（APPNAME-08 取证）。
 * 从该卡片的 genui webview 向上找容器，读按钮文字、testid 与 destructive 错误条文字。
 */
export async function readGenuiCardState(main: CdpSession, appId: string): Promise<{ buttons: Array<{ text: string; disabled: boolean }>; inline_error: string | null }> {
  return evaluate<{ buttons: Array<{ text: string; disabled: boolean }>; inline_error: string | null }>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    for (const w of document.querySelectorAll('webview')) {
      const src = w.getAttribute('src') || ''
      if (!src.includes('/genui-apps/${appId}/index.html')) continue
      let el = w.parentElement
      for (let i = 0; i < 6 && el; i++) {
        const buttons = Array.from(el.querySelectorAll('button')).map((b) => ({
          text: text(b).slice(0, 40),
          disabled: Boolean(b.disabled),
        }))
        const hasCardActions = buttons.some((b) => /在右侧打开|保存到本机|保存到空间|已保存到空间/.test(b.text))
        if (hasCardActions) {
          const errorEl = Array.from(el.querySelectorAll('div')).find((d) => /text-destructive/.test(String(d.className || '')))
          return { buttons, inline_error: errorEl ? text(errorEl).slice(0, 160) : null }
        }
        el = el.parentElement
      }
    }
    return { buttons: [], inline_error: null }
  })()`).catch(() => ({ buttons: [], inline_error: null }))
}

/**
 * 从「卡片容器」读卡片按钮与内联错误（不依赖 webview）：应用文件被挪走时 webview
 * 加载失败不渲染，容器定位退化为「含保存按钮、不含排除按钮」的最近祖先。
 */
export async function readGenuiCardStateByContainer(
  main: CdpSession,
  excludeWithButtons: readonly string[],
): Promise<{ buttons: Array<{ text: string; disabled: boolean }>; inline_error: string | null }> {
  return evaluate<{ buttons: Array<{ text: string; disabled: boolean }>; inline_error: string | null }>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim()
    const excluded = new Set(${JSON.stringify(excludeWithButtons)})
    for (const b of document.querySelectorAll('button')) {
      const t = text(b)
      if (!/在右侧打开|保存到本机|保存到空间|已保存到空间/.test(t)) continue
      let container = b.parentElement
      let hit = null
      for (let i = 0; i < 6 && container; i++) {
        const containerButtons = Array.from(container.querySelectorAll('button')).map((x) => text(x))
        if (containerButtons.some((x) => excluded.has(x))) break
        if (containerButtons.some((x) => /在右侧打开|保存到本机|保存到空间|已保存到空间/.test(x))) hit = container
        container = container.parentElement
      }
      if (!hit) continue
      const errorEl = Array.from(hit.querySelectorAll('div')).find((d) => /text-destructive/.test(String(d.className || '')))
      return {
        buttons: Array.from(hit.querySelectorAll('button')).map((x) => ({ text: text(x).slice(0, 40), disabled: Boolean(x.disabled) })),
        inline_error: errorEl ? text(errorEl).slice(0, 160) : null,
      }
    }
    return { buttons: [], inline_error: null }
  })()`).catch(() => ({ buttons: [], inline_error: null }))
}

/**
 * 按卡片标题读卡片按钮与内联错误（webview 缺席时用；标题来自首页空间行的应用名）。
 */
export async function readGenuiCardStateByTitle(
  main: CdpSession,
  cardTitle: string,
): Promise<{ buttons: Array<{ text: string; disabled: boolean }>; inline_error: string | null }> {
  return evaluate<{ buttons: Array<{ text: string; disabled: boolean }>; inline_error: string | null }>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim()
    const title = ${JSON.stringify(cardTitle)}
    if (!title) return { buttons: [], inline_error: null }
    const anchors = Array.from(document.querySelectorAll('span, h3')).filter((el) => text(el) === title && el.getBoundingClientRect().width > 0)
    for (const span of anchors) {
      let el = span.parentElement
      for (let i = 0; i < 8 && el; i++) {
        const cardButtons = Array.from(el.querySelectorAll('button')).filter((x) => /在右侧打开|保存到本机|保存到空间|已保存到空间/.test(text(x)))
        if (cardButtons.length > 0) {
          const errorEl = Array.from(el.querySelectorAll('div')).find((d) => /text-destructive/.test(String(d.className || '')))
          return {
            buttons: cardButtons.map((x) => ({ text: text(x).slice(0, 40), disabled: Boolean(x.disabled) })),
            inline_error: errorEl ? text(errorEl).slice(0, 160) : null,
          }
        }
        el = el.parentElement
      }
    }
    return { buttons: [], inline_error: null }
  })()`).catch(() => ({ buttons: [], inline_error: null }))
}

/** 等某个应用卡片的内联错误条出现并含非空文字（APPNAME-08）；webview 缺席时走容器兜底。 */
export async function waitForCardInlineError(
  main: CdpSession,
  appId: string,
  timeoutMs = 20_000,
  opts: { excludeWithButtons?: readonly string[]; cardTitle?: string } = {},
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  let last: string | null = null
  for (;;) {
    const state = await readGenuiCardState(main, appId)
    last = state.inline_error
    if (last && last.length > 0) return last
    const byContainer = await readGenuiCardStateByContainer(main, opts.excludeWithButtons ?? [])
    if (byContainer.inline_error && byContainer.inline_error.length > 0) return byContainer.inline_error
    if (opts.cardTitle) {
      const byTitle = await readGenuiCardStateByTitle(main, opts.cardTitle)
      if (byTitle.inline_error && byTitle.inline_error.length > 0) return byTitle.inline_error
    }
    if (Date.now() >= deadline) return last ?? byContainer.inline_error
    await sleep(700)
  }
}

// ------------------------------------------------------------------ 应用文件挪走与还原（APPNAME-08）

/**
 * 安全 id 记号校验（L1）：与产品 genui-app-data.ts 的 GENUI_APP_PATH_PATTERN 捕获组
 * （`[A-Za-z0-9][A-Za-z0-9_-]*`）同模式。应用 id / 本机项 id / myapps 行 id 全按这个校验，
 * 含 `..`、`/` 等 DNA 的字符串不进任何文件路径或选择器。
 */
export function isSafeIdToken(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)
}

/** 从会话目录拼 genui 应用 index.html 的路径；appId 不合法时返回 null（拼出来的路径可能越出应用目录）。 */
export function genuiIndexPath(sessionDir: string | null, appId: string): string | null {
  if (!sessionDir || !isSafeIdToken(appId)) return null
  return join(sessionDir, 'data', 'genui-apps', appId, 'index.html')
}

/** pending-restore 记录文件（挪走前先落盘，进程被杀也能还原；放在应用目录自身）。 */
export function pendingRestorePath(indexPath: string): string {
  return join(indexPath, '..', 'pending-restore.json')
}

export interface PendingRestoreRecord {
  index_path: string
  saved_path: string
  moved_at: string
}

function writePendingRestore(indexPath: string, record: PendingRestoreRecord): void {
  writeFileSync(pendingRestorePath(indexPath), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
}

export function clearPendingRestore(indexPath: string): void {
  try {
    unlinkSync(pendingRestorePath(indexPath))
  } catch { /* 本来就不在 */ }
}

/** 读应用目录里的 pending-restore.json（没有/读不懂返回 null）。 */
export function readPendingRestore(indexPath: string): PendingRestoreRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(pendingRestorePath(indexPath), 'utf8')) as PendingRestoreRecord
    if (parsed?.index_path && parsed?.saved_path) return parsed
    return null
  } catch {
    return null
  }
}

/** 还原结果：ok 之外带说明（原位被重建时备份被清掉并说明，不再静默 false）。 */
export interface RestoreOutcome {
  ok: boolean
  note?: string
}

/** 还原挪走的 index.html。原位被重建（目标已在）时：备份是我们挪出去的原文件，产品已重写原位 → 删掉备份，ok=true 带 note。 */
export function restoreIndexHtml(savedPath: string, indexPath: string): RestoreOutcome {
  if (!existsSync(savedPath)) {
    return existsSync(indexPath) ? { ok: true, note: 'backup_missing_target_present' } : { ok: false, note: 'backup_missing' }
  }
  if (existsSync(indexPath)) {
    // 原位被重建：留着 .away-<ts> 会污染应用目录，删掉自己的备份（还原语义已完成）。
    unlinkSync(savedPath)
    return { ok: true, note: 'target_rebuilt_backup_removed' }
  }
  renameSync(savedPath, indexPath)
  return { ok: true }
}

/** 把 index.html 挪走（改名加后缀），返回还原所需信息；文件本来就不在时返回 null。 */
export function moveIndexHtmlAway(indexPath: string, suffix: string): { saved_path: string } | null {
  if (!existsSync(indexPath)) return null
  const savedPath = `${indexPath}.${suffix}`
  // 挪之前先落 pending-restore 记录（M8）：进程被 Ctrl-C/杀掉时下一次运行能照单还原，
  // 不再留下孤儿 .away-<ts>。
  writePendingRestore(indexPath, { index_path: indexPath, saved_path: savedPath, moved_at: new Date().toISOString() })
  try {
    renameSync(indexPath, savedPath)
  } catch (error) {
    clearPendingRestore(indexPath)
    throw error
  }
  return { saved_path: savedPath }
}

/**
 * 按 pending-restore.json 还原上次没还完的挪移（Ctrl-C 遗留），成功后删掉记录。
 * 返回是否做了还原与结果说明；没有记录时 note='no_pending_record'。
 */
export function restoreFromPending(indexPath: string): RestoreOutcome & { record: PendingRestoreRecord | null } {
  const record = readPendingRestore(indexPath)
  if (!record) return { ok: true, note: 'no_pending_record', record: null }
  const outcome = restoreIndexHtml(record.saved_path, record.index_path)
  if (outcome.ok) clearPendingRestore(record.index_path)
  return { ...outcome, record }
}

/**
 * 挪移进行中的信号兜底（M8）：SIGINT/SIGTERM 时同步还原并清掉 pending 记录再退出
 * （还原是 renameSync，同步完成）。返回 dispose（移除监听；幂等）。
 */
export function installRestoreSignalHandlers(indexPath: string): () => void {
  const handler = (signal: NodeJS.Signals): void => {
    try {
      const record = readPendingRestore(indexPath)
      if (record) {
        restoreIndexHtml(record.saved_path, record.index_path)
        clearPendingRestore(record.index_path)
      }
    } catch { /* 退出路径上尽力而为 */ }
    process.exit(signal === 'SIGINT' ? 130 : 143)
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

/** 核对还原后的 index.html 在原位。 */
export function indexHtmlPresent(indexPath: string): boolean {
  try {
    return existsSync(indexPath) && statSync(indexPath).size > 0
  } catch {
    return false
  }
}

// ------------------------------------------------------------------ 连接与指针（转发旧 lib 的薄封装）

/** 读实例指针并确保主窗口可见（隐藏时前置），返回连接。调用方负责 cdp.close()。 */
export async function connectInstance(repoRoot: string, instance: number, instanceRoot: string): Promise<{ pointer: SessionPointer; cdp: CdpClient; main: CdpSession; activated: boolean }> {
  const pointer = readSessionPointer(resolve(repoRoot), instance, resolve(instanceRoot))
  const { cdp, main } = await connectMain(pointer.session)
  const visible = await ensureWindowVisible(main, pointer.session)
  return { pointer, cdp, main, activated: visible.activated }
}

/** 进项目并打开已有会话（setup 复跑与 APPNAME-08 回对话用）。 */
export async function enterProjectSession(main: CdpSession, projectId: string, sessionId: string): Promise<void> {
  // 首页会保留上一次的滚动位置（项目卡片可能已在视口上方），先滚回去再进项目。
  await evaluate(main, `(() => {
    const card = document.querySelector(${JSON.stringify(SPACE_SELECTORS.projectCard(projectId))})
    if (card) card.scrollIntoView({ block: 'center' })
    const main0 = document.querySelector(${JSON.stringify(CHAT_AREA_SELECTORS.mainScrollViewport)})
    if (main0) main0.scrollTop = 0
    window.scrollTo(0, 0)
    return true
  })()`).catch(() => undefined)
  await sleep(600)
  await enterProject(main, projectId)
  await openExistingSession(main, sessionId)
}
