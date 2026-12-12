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
import { existsSync, renameSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CdpClient,
  CdpError,
  clickAt,
  clickSelector,
  evaluate,
  redactSecrets,
  screenshot,
  sleep,
  waitFor,
  type CdpSession,
} from '../cdp.ts'
import { LiveAdminError, type SessionInfo } from '../launch.ts'
import {
  LOG_PREFIX,
  attachAppTarget,
  connectMain,
  enterProject,
  findSessionFiles,
  readSessionPointer,
  screenshotTo,
  type SessionPointer,
} from './apps-refactor-lib.ts'

export { LOG_PREFIX }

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
  projectHomeButton: '[data-testid="project-home-button"]',
  projectCard: (projectId: string) => `[data-testid="home-project-card"][data-product-space-id="${projectId}"]`,
  accountMenu: '[data-testid="topbar-account"]',
  spaceSwitcher: '[data-testid="product-space-switcher"]',
  spaceItem: '[data-testid="product-space-item"]',
  spaceCurrentLabel: '[data-testid="product-space-current-label"]',
  homeAppsTitle: '[data-testid="home-apps-title"]',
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

/** 本机项行 / 空间保存行与行内操作的定位器。 */
export const homeMyAppLocalItem = (itemId: string): string => `[data-testid="home-myapp-local-${itemId}"]`
export const homeMyAppLocalButton = (itemId: string, action: 'open' | 'remove'): string =>
  `[data-testid="home-myapp-local-${action}-${itemId}"]`
export const homeMyAppRowButton = (appId: string, action: 'publish' | 'withdraw' | 'delete' | 'open'): string =>
  `[data-testid="home-myapp-${action}-${appId}"]`
export const homeMyAppBadge = (appId: string, saved = false): string =>
  saved ? `[data-testid="home-myapp-badge-saved-${appId}"]` : `[data-testid="home-myapp-badge-${appId}"]`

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

/** 空间保存行的发布入口判定（APPNAME-06 另一半）。收宽松形状（conclude 投影也用）。 */
export function judgePublishEntry(
  spaceKind: 'enterprise' | 'personal',
  rows: Array<{ buttons?: Array<{ testid?: string }> }>,
): { passed: boolean; observed: string } {
  const withPublish = rows.filter((row) => (row.buttons ?? []).some((button) => (button.testid ?? '').startsWith('home-myapp-publish-')))
  if (spaceKind === 'enterprise') {
    const passed = rows.length > 0 && withPublish.length > 0
    return { passed, observed: `企业空间：空间保存行 ${rows.length} 行，带发布入口 ${withPublish.length} 行` }
  }
  // 个人空间行数为 0 时「无发布入口」按空态成立（vacuous）——明确记是哪一种情形跑的。
  if (rows.length === 0) {
    return { passed: true, observed: '个人空间：当前没有空间保存行（0 行），「无发布入口」按空态成立（vacuous）' }
  }
  return { passed: withPublish.length === 0, observed: `个人空间：空间保存行 ${rows.length} 行，带发布入口 ${withPublish.length} 行` }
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

/** 成员可见性一步判定（APPNAME-09，纯函数）：目录行名与期望对照。 */
export interface MemberDirectoryVerdict {
  passed: boolean
  observed: string
}

export interface MemberDirectoryBaseline {
  /** 动作之前目录里同名条目数（同名已发布的历史行会让「按名字找」失真，用差值对照）。 */
  unpublished_count: number
  local_count: number
  note?: string
}

export function judgeMemberDirectoryStep(
  phase: 'before_publish' | 'after_publish',
  directoryNames: string[],
  unpublishedName: string | null,
  localName: string | null,
  baseline?: MemberDirectoryBaseline,
): MemberDirectoryVerdict {
  const countOf = (name: string | null): number =>
    name === null ? 0 : directoryNames.filter((row) => row === name).length
  if (phase === 'before_publish') {
    if (baseline) {
      const leaked = countOf(unpublishedName) > baseline.unpublished_count
      const localLeaked = countOf(localName) > baseline.local_count
      return {
        passed: !leaked && !localLeaked,
        observed: `发布前目录=[${directoryNames.join('、') || '空'}]；未发布「${unpublishedName ?? '?'}」${countOf(unpublishedName)} 行（基线 ${baseline.unpublished_count}，${leaked ? '多了（违规）' : '没多'}）；本机「${localName ?? '?'}」${countOf(localName)} 行（基线 ${baseline.local_count}，${localLeaked ? '多了（违规）' : '没多'}）${baseline.note ? `；${baseline.note}` : ''}`,
      }
    }
    const leaked = unpublishedName !== null && directoryNames.includes(unpublishedName)
    const localLeaked = localName !== null && directoryNames.includes(localName)
    return {
      passed: !leaked && !localLeaked,
      observed: `发布前目录=[${directoryNames.join('、') || '空'}]；未发布「${unpublishedName ?? '?'}」${leaked ? '出现（违规）' : '未出现'}；本机「${localName ?? '?'}」${localLeaked ? '出现（违规）' : '未出现'}`,
    }
  }
  if (baseline) {
    const visible = countOf(unpublishedName) > baseline.unpublished_count
    return {
      passed: visible,
      observed: `发布后目录=[${directoryNames.join('、') || '空'}]；已发布「${unpublishedName ?? '?'}」${countOf(unpublishedName)} 行（基线 ${baseline.unpublished_count}，${visible ? '多了（发布生效）' : '没多（违规）'}）`,
    }
  }
  const visible = unpublishedName !== null && directoryNames.includes(unpublishedName)
  return {
    passed: visible,
    observed: `发布后目录=[${directoryNames.join('、') || '空'}]；已发布「${unpublishedName ?? '?'}」${visible ? '出现' : '未出现（违规）'}`,
  }
}

// ------------------------------------------------------------------ 纯函数：conclude-space 判定

export const SPACE_CONCLUSION_STATUSES = ['passed', 'failed', 'not_run', 'not_applicable_on_this_build'] as const
export type SpaceConclusionStatus = (typeof SPACE_CONCLUSION_STATUSES)[number]

export interface SpaceConclusion {
  scenario_id: string
  status: SpaceConclusionStatus
  observed: string
  evidence: string[]
}

/** conclude-space 读取的阶段结果包（各子命令 result.json 的只读投影）。 */
export interface SpaceConcludeInputs {
  setup?: {
    status?: string
    app_a?: { app_id?: string | null; title?: string | null; saved_local?: boolean }
    app_b?: { app_id?: string | null; title?: string | null; saved_space?: boolean }
  }
  home?: {
    status?: string
    reading?: {
      my_apps?: { title?: string | null; count_badge?: string | null; subtitle?: string | null }
      counts?: { local: number; space: number }
      local_items?: unknown[]
      space_rows?: Array<{ name?: string | null; publish_state?: string | null; buttons?: Array<{ testid?: string }> }>
      directory?: { title?: string | null; rows?: string[] }
      forbidden_word_matches?: Array<{ word: string; context: string }>
    }
    all_apps?: { entry_found?: boolean; page_title?: string | null }
    local_open?: { passed?: boolean }
    local_remove?: { passed?: boolean; count_before?: string | null; count_after?: string | null }
    publish?: { passed?: boolean; toast?: string | null; badge_after?: string | null; directory_contains?: boolean; service_error?: boolean }
    withdraw?: { passed?: boolean; toast?: string | null; badge_after?: string | null; directory_contains?: boolean; code?: string; note?: string }
    save_failure?: { status?: string; text?: string | null; verdict?: SaveFailureVerdict }
  }
  personal?: {
    status?: string
    switch?: { passed?: boolean; current_label?: string | null }
    reading?: {
      my_apps?: { title?: string | null; count_badge?: string | null; subtitle?: string | null }
      counts?: { local: number; space: number }
      space_rows?: Array<{ buttons?: Array<{ testid?: string }> }>
    }
    local_open?: { passed?: boolean }
    local_remove?: { passed?: boolean }
  }
  member?: {
    status?: string
    publish?: { passed?: boolean; service_error?: boolean; toast?: string | null }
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

/**
 * conclude-space 的单场景判定（纯函数，单测覆盖）。六个场景：
 * - APPNAME-02：标题「我的应用」+ 徽标 = 本机 + 空间 + 两类标记都在（企业读数为主，个人读数佐证）。
 * - APPNAME-03：目录标题「空间应用」+ 全部空间应用入口与页面标题 + 无旧说法。
 * - APPNAME-05：本机打开 + 本机移除（计数减一）+ 发布回目录 + 撤回出目录。
 * - APPNAME-06：企业半边（副标题带发布条款、行上有发布入口）与个人半边（副标题短句、无发布入口）都要成立。
 * - APPNAME-08：保存失败提示是新文案且无旧文案；没触发就 not_run。
 * - APPNAME-09：成员两步目录判定。
 */
export function judgeSpaceScenario(scenarioId: string, inputs: SpaceConcludeInputs): SpaceConclusion {
  const base = (status: SpaceConclusionStatus, observed: string, evidence: string[]): SpaceConclusion =>
    ({ scenario_id: scenarioId, status, observed, evidence })

  if (scenarioId === 'APPNAME-02') {
    const home = inputs.home
    if (!home?.reading) return noEvidence(scenarioId)
    const reading = home.reading
    const counts = reading.counts ?? { local: 0, space: 0 }
    const verdict = judgeCountBadge(reading.my_apps?.count_badge ?? null, counts.local, counts.space)
    const titleOk = reading.my_apps?.title === SPACE_LABELS.myAppsTitle
    const badgesOk = (reading.local_items?.length ?? 0) > 0 && (reading.space_rows?.length ?? 0) > 0
    const facts = [
      `标题=${reading.my_apps?.title ?? '?'}（${titleOk ? '对' : '不对'}）`,
      verdict.observed,
      `本机项=${reading.local_items?.length ?? 0}，空间行=${reading.space_rows?.length ?? 0}`,
    ]
    if (home.status !== 'ok') facts.push(`home 阶段 status=${home.status ?? '?'}`)
    return base(
      titleOk && verdict.passed && badgesOk && home.status === 'ok' ? 'passed' : 'failed',
      facts.join('；'),
      ['home/result.json', 'home/home.png'],
    )
  }

  if (scenarioId === 'APPNAME-03') {
    const home = inputs.home
    if (!home?.reading?.directory) return noEvidence(scenarioId)
    const reading = home.reading
    const directoryTitle = reading.directory?.title ?? null
    const directoryOk = directoryTitle === SPACE_LABELS.directoryTitle
    const allApps = home.all_apps ?? {}
    const allAppsOk = allApps.entry_found === true && allApps.page_title === SPACE_LABELS.allAppsEntry
    const forbidden = reading.forbidden_word_matches ?? []
    const clean = forbidden.length === 0
    const facts = [
      `目录分区标题=${directoryTitle ?? '?'}（${directoryOk ? '对' : '不对'}）`,
      `全部空间应用入口=${allApps.entry_found === true ? '有' : '未找到'}，页面标题=${allApps.page_title ?? '(未读到)'}`,
      `旧说法命中=${forbidden.length === 0 ? '无' : JSON.stringify(forbidden).slice(0, 300)}`,
    ]
    // 入口缺失视为本构建不含该功能（源码里 AllAppsView 无渲染方佐证），其余照判。
    if (allApps.entry_found !== true) {
      facts.push('首页没有「全部空间应用」入口：视为本构建不含全部应用页功能')
      return base(directoryOk && clean ? 'not_applicable_on_this_build' : 'failed', facts.join('；'), ['home/result.json', 'home/home.png'])
    }
    return base(directoryOk && allAppsOk && clean ? 'passed' : 'failed', facts.join('；'), ['home/result.json', 'home/all-apps.png'])
  }

  if (scenarioId === 'APPNAME-05') {
    const home = inputs.home
    if (!home) return noEvidence(scenarioId)
    const openOk = home.local_open?.passed === true
    const removeOk = home.local_remove?.passed === true
    const publishOk = home.publish?.passed === true
    const withdrawOk = home.withdraw?.passed === true
    const facts = [
      `本机打开=${openOk ? '通过' : '未过'}`,
      `本机移除=${removeOk ? `通过（计数 ${home.local_remove?.count_before ?? '?'}→${home.local_remove?.count_after ?? '?'}）` : '未过'}`,
      `发布=${publishOk ? `通过（提示=${home.publish?.toast ?? '?'}，徽标=${home.publish?.badge_after ?? '?'}，入目录=${home.publish?.directory_contains === true ? '是' : '否'}）` : `未过（提示=${home.publish?.toast ?? '?'}）`}`,
      `撤回=${withdrawOk ? `通过（提示=${home.withdraw?.toast ?? '?'}，徽标=${home.withdraw?.badge_after ?? '?'}，出目录=${home.withdraw?.directory_contains === false ? '是' : '否'}）` : `未过（${home.withdraw?.code ?? home.withdraw?.toast ?? '无读数'}）`}`,
    ]
    // 验收口径：发布失败 → failed（提示原文入档）；只有客户端暴露出明确环境错误
    // （HTTP 5xx/网络）才 not_run——本构建提示不暴露状态码，按 failed 记。
    if (home.publish?.service_error === true || home.withdraw?.code === 'PUBLISH_FAILED_WITHDRAW_SKIPPED') {
      facts.push('myapps:publish 被服务端拒绝（无法发布提示，客户端未暴露 HTTP 状态码；同会话列表/保存正常）')
      return base('failed', facts.join('；'), ['home/result.json', 'home/publish-confirm.png', 'home/local-open.png'])
    }
    return base(openOk && removeOk && publishOk && withdrawOk ? 'passed' : 'failed', facts.join('；'), ['home/result.json', 'home/local-open.png', 'home/published.png', 'home/withdrawn.png'])
  }

  if (scenarioId === 'APPNAME-06') {
    const home = inputs.home
    const personal = inputs.personal
    if (!home?.reading || !personal?.reading) {
      return base('not_run', `企业半边${home?.reading ? '有' : '缺'}，个人半边${personal?.reading ? '有' : '缺'}（缺的半边对应阶段没跑）`, ['home/result.json', 'personal/result.json'])
    }
    const enterpriseSubtitle = judgeSubtitle('enterprise', home.reading.my_apps?.subtitle ?? null)
    const personalSubtitle = judgeSubtitle('personal', personal.reading.my_apps?.subtitle ?? null)
    const enterprisePublish = judgePublishEntry('enterprise', home.reading.space_rows ?? [])
    const personalPublish = judgePublishEntry('personal', personal.reading.space_rows ?? [])
    const passed = enterpriseSubtitle.passed && enterprisePublish.passed
      && personalSubtitle.passed && personalPublish.passed
    const facts = [
      `企业副标题：${enterpriseSubtitle.observed}（期望 ${enterpriseSubtitle.expected}）`,
      `企业发布入口：${enterprisePublish.observed}`,
      `个人副标题：${personalSubtitle.observed}（期望 ${personalSubtitle.expected}）`,
      `个人发布入口：${personalPublish.observed}`,
    ]
    return base(passed ? 'passed' : 'failed', facts.join('；'), ['home/result.json', 'personal/result.json'])
  }

  if (scenarioId === 'APPNAME-08') {
    const failure = inputs.home?.save_failure
    if (!failure) return noEvidence(scenarioId)
    if (failure.status === 'not_run') {
      return base('not_run', `失败场景没触发：${failure.text ?? '无原因记录'}`, ['home/result.json'])
    }
    const verdict = failure.verdict
    if (!verdict) return base('not_run', '失败文案没读到（截图与读数见 result.json）', ['home/result.json'])
    return base(
      verdict.passed ? 'passed' : 'failed',
      `失败提示原文=「${failure.text ?? ''}」；新文案命中=${JSON.stringify(verdict.matched_new)}；旧文案命中=${JSON.stringify(verdict.matched_old)}`,
      ['home/result.json', 'home/save-failure.png'],
    )
  }

  if (scenarioId === 'APPNAME-09') {
    const member = inputs.member
    if (!member?.before_publish || !member.after_publish) {
      // 两步读数缺一步，但失败原因若是发布被服务端拒，写明后记 not_run（环境证据在 member/result.json）。
      const blocked = member?.publish?.service_error === true
      return base('not_run', `成员两步目录读数缺一步（前=${member?.before_publish ? '有' : '缺'}，后=${member?.after_publish ? '有' : '缺'}）${blocked ? `；原因：所有者侧发布被服务端拒（提示=${member.publish?.toast ?? '?'}），发布后目录无法形成` : ''}`, ['member/result.json'])
    }
    // 发布生效那半边被服务端阻断时，「发布后目录」读数只证目录未变，不能当通过证据。
    if (member.publish?.service_error === true) {
      return base('not_run', `${member.before_publish.observed}；${member.after_publish.observed}；发布生效面无法验证（所有者侧发布被服务端拒：${member.publish.toast ?? '?'}），记 not_run`, ['member/result.json', 'member/member-before.png', 'member/member-after.png'])
    }
    const passed = member.before_publish.passed && member.after_publish.passed
    return base(passed ? 'passed' : 'failed', `${member.before_publish.observed}；${member.after_publish.observed}`, ['member/result.json', 'member/member-before.png', 'member/member-after.png'])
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

/** 通用稳定等待：读数 JSON 串连续两次一致才算稳（列表/徽标延迟落位用）。 */
export async function readStable<T>(read: () => Promise<T>, timeoutMs = 12_000, intervalMs = 1200): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = await read()
  let signature = JSON.stringify(last)
  for (;;) {
    await sleep(intervalMs)
    const next = await read()
    const nextSignature = JSON.stringify(next)
    if (nextSignature === signature) return next
    last = next
    signature = nextSignature
    if (Date.now() >= deadline) return next
  }
}

// ------------------------------------------------------------------ 首页导航与读数

/** 回首页并等「我的应用」分区落位（项目页签走角落返回首页，普通页签走顶栏首页）。 */
export async function goHome(main: CdpSession, timeoutMs = 45_000): Promise<void> {
  const cornerHome = await evaluate<boolean>(main, `Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.projectHomeButton)}))`).catch(() => false)
  const selector = cornerHome ? SPACE_SELECTORS.projectHomeButton : SPACE_SELECTORS.homeTab
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await clickSelector(main, selector, 15_000)
      break
    } catch (error) {
      if (attempt === 2) throw error instanceof Error ? error : new CdpError(String(error))
      await sleep(1500)
    }
  }
  await waitFor(main, '首页「我的应用」分区或目录标题', timeoutMs, `(() => {
    const ready = Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeMyApps)}))
      || Boolean(document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeAppsTitle)}))
    const splash = Boolean(document.querySelector('.z-splash'))
    return ready && !splash
  })()`, 600)
  // 首页会保留上次的滚动位置；回到顶部，保证分区读数与行点击都在视口逻辑内。
  await evaluate(main, `(() => {
    const main0 = document.querySelector('[data-radix-scroll-area-viewport]')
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

/** 读「空间应用」目录行名（home-directory-app 的 h3）与分区标题。 */
export async function readDirectory(main: CdpSession): Promise<{ title: string | null; rows: string[] }> {
  return evaluate<{ title: string | null; rows: string[] }>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const titleEl = document.querySelector(${JSON.stringify(SPACE_SELECTORS.homeAppsTitle)})
    const rows = Array.from(document.querySelectorAll(${JSON.stringify(SPACE_SELECTORS.directoryAppRow)})).map((card) => {
      const h3 = card.querySelector('h3')
      return h3 ? text(h3) : text(card).slice(0, 60)
    })
    return { title: titleEl ? text(titleEl) : null, rows }
  })()`).catch(() => ({ title: null, rows: [] }))
}

/** 读首页全部旅程事实（一次 evaluate；正文旧说法扫描一并做）。 */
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
  forbidden_word_matches: Array<{ word: string; context: string }>
  current_space_label: string | null
}> {
  const reading = await evaluate<{
    directory: { title: string | null; rows: string[] }
    my_apps: MyAppsReading & { present: boolean }
    all_apps_entry: Array<{ tag: string; testid: string | null; text: string }>
    body_text: string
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
    const body = document.body.innerText || ''
    const matches = []
    const re = /${SPACE_LABELS.forbiddenWords.join('|')}/g
    let m
    while ((m = re.exec(body)) !== null && matches.length < 10) {
      matches.push({ word: m[0], context: body.slice(Math.max(0, m.index - 20), m.index + 24).replace(/\\s+/g, ' ') })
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
      body_text: body.slice(0, 4000),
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
      forbidden_word_matches: [{ word: '(读数失败)', context: 'readHomeSpaceFacts evaluate 失败' }],
      current_space_label: null,
    }
  }
  const { body_text: rawBody } = reading
  void rawBody
  const forbidden = findForbiddenWordMatches(reading.body_text)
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

/**
 * 在首页打开本机项：点 home-myapp-local-open-<itemId>，等出现该应用的 webview 目标
 * （webapp 页签的 webview src 带 /genui-apps/<appId>/index.html），截图返回事实。
 */
export async function openLocalApp(
  main: CdpSession,
  itemId: string,
  appId: string,
  stepDir: string,
  cdp: CdpClient,
): Promise<{ passed: boolean; target_url_tail: string | null }> {
  await clickRowButton(main, homeMyAppLocalButton(itemId, 'open'), 15_000)
  const attached = await attachAppTarget(cdp, appId, 20_000).catch(() => null)
  let urlTail: string | null = null
  if (attached) {
    urlTail = (attached.target.url || '').slice(-120)
    try {
      await screenshot(attached.session, join(stepDir, 'local-open-webview.png'))
    } catch { /* 应用本体截图失败不阻塞 */ }
    // flatten 会话共享同一条浏览器级连接：只 Detach 目标会话，绝不能 close 整条连接。
    await cdp.send('Target.detachFromTarget', {}, attached.session.sessionId).catch(() => undefined)
  }
  await sleep(1200)
  await screenshotTo(main, stepDir, 'local-open')
  return { passed: Boolean(attached), target_url_tail: urlTail }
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
 * 移除本机项：点行内「移除」→ 若出现通用确认对话框就点确认（源码里 TabShell 的
 * removeApp 是直接移除，确认框可能不出现——出现与否都是如实记录的事实）→ 等行消失。
 * 返回移除前后的分区读数供计数核对。
 */
export async function removeLocalApp(
  main: CdpSession,
  itemId: string,
  stepDir: string,
): Promise<{ passed: boolean; confirm_shown: boolean; before: MyAppsReading['local_items']; after: MyAppsReading['local_items']; count_before: string | null; count_after: string | null; confirm_title: string | null }> {
  const before = (await readHomeSpaceFacts(main)).local_items
  const countBefore = (await readHomeSpaceFacts(main)).my_apps.count_badge
  await clickRowButton(main, homeMyAppLocalButton(itemId, 'remove'), 15_000)
  // 确认对话框（confirm-dialog）3 秒内出现就点确认；不出现视为该入口无确认（记录事实）。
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
  if (confirmShown) await clickDialogConfirm(main, SPACE_SELECTORS.confirmDialogAction)
  // 等行真的消失（列表本地态更新通常立即，给 8 秒余量）。
  const gone = await waitFor(main, '本机项从列表消失', 8000, `!document.querySelector(${JSON.stringify(homeMyAppLocalButton(itemId, 'open'))})`, 400).catch(() => false)
  const after = (await readHomeSpaceFacts(main)).local_items
  const countAfter = (await readHomeSpaceFacts(main)).my_apps.count_badge
  await screenshotTo(main, stepDir, 'removed')
  return { passed: Boolean(gone), confirm_shown: confirmShown, before, after, count_before: countBefore, count_after: countAfter, confirm_title: confirmTitle }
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
}

/**
 * 读顶栏页签条（app-topbar 里的 group/tab 容器；首页页签是独立 button 不在内）。
 * 实测事实：点应用卡片的「保存到本机」会把应用作为 webapp 页签打开并**切换过去**，
 * 对话盘面留在隐藏 DOM 里（按钮读得到但矩形为零、点不了）——保存动作之后要先切回项目页签。
 */
export async function readTopbarTabs(main: CdpSession): Promise<TopbarTabReading[]> {
  return evaluate<TopbarTabReading[]>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const topbar = document.querySelector('[data-testid="app-topbar"]')
    if (!topbar) return []
    return Array.from(topbar.querySelectorAll('[class*="group/tab"]')).map((el) => ({
      text: text(el).slice(0, 40),
      active: String(el.className || '').includes('client-material-card'),
    }))
  })()`).catch(() => [])
}

/** 按标题把顶栏页签点活（真实点击可见中心）。返回是否点到。 */
export async function activateTabByTitle(main: CdpSession, title: string, timeoutMs = 15_000): Promise<boolean> {
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const topbar = document.querySelector('[data-testid="app-topbar"]')
    if (!topbar) return null
    for (const el of topbar.querySelectorAll('[class*="group/tab"]')) {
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
  for (let i = 0; i < 10; i++) {
    const focusedKind = await evaluate<string | null>(main, `((document.activeElement && document.activeElement.getAttribute('data-space-kind')) || null)`).catch(() => null)
    const focusedName = await evaluate<string | null>(main, `((document.activeElement && document.activeElement.getAttribute('data-space-name')) || null)`).catch(() => null)
    if (focusedKind === kind && (!name || focusedName === name)) break
    await key('ArrowDown', 'ArrowDown', 40)
  }
  await key('Enter', 'Enter', 13)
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
 * 按卡片标题点按钮（无 webview 时的可靠圈定）：应用文件被挪走后卡片的 webview 不渲染，
 * appId 圈定与「排除另一张卡的按钮」都可能失真（实测会把同名动作点到第一张卡上）。
 * 改为按卡片头部标题圈定：从目标按钮向上找同时含标题文字的最近容器。
 */
export async function clickGenuiCardButtonByTitle(
  main: CdpSession,
  cardTitle: string,
  buttonText: string,
  timeoutMs = 20_000,
): Promise<{ clicked: boolean; text: string | null }> {
  const finder = `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim()
    const title = ${JSON.stringify(cardTitle)}
    if (!title) return null
    // 从标题元素（卡片头部的 span/h3，精确等于标题）出发向上找带目标按钮的容器——
    // 不能从按钮出发向上找「含标题的祖先」：盘面容器总包含两张卡的文字，会点到另一张卡（实测教训）。
    const anchors = Array.from(document.querySelectorAll('span, h3')).filter((el) => text(el) === title && el.getBoundingClientRect().width > 0)
    for (const span of anchors) {
      let el = span.parentElement
      for (let i = 0; i < 8 && el; i++) {
        const btn = Array.from(el.querySelectorAll('button')).find((b) => text(b) === ${JSON.stringify(buttonText)})
        if (btn) {
          const r = btn.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) return null
          if (r.top < 0 || r.bottom > (window.innerHeight || 800)) { btn.scrollIntoView({ block: 'center' }); return 'scrolled' }
          const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
          const covered = !(hit === btn || btn.contains(hit) || (hit && hit.contains(btn)))
          if (covered) return null
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, t: text(btn).slice(0, 40) }
        }
        el = el.parentElement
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

/** 从会话目录拼 genui 应用 index.html 的路径（config/workspaces/<工作区>/project-sessions/…）。 */
export function genuiIndexPath(sessionDir: string | null, appId: string): string | null {
  if (!sessionDir) return null
  return join(sessionDir, 'data', 'genui-apps', appId, 'index.html')
}

/** 把 index.html 挪走（改名加后缀），返回还原所需信息；文件本来就不在时返回 null。 */
export function moveIndexHtmlAway(indexPath: string, suffix: string): { saved_path: string } | null {
  if (!existsSync(indexPath)) return null
  const savedPath = `${indexPath}.${suffix}`
  renameSync(indexPath, savedPath)
  return { saved_path: savedPath }
}

/** 还原挪走的 index.html；目标已存在时不覆盖（如实报 false）。 */
export function restoreIndexHtml(savedPath: string, indexPath: string): boolean {
  if (!existsSync(savedPath)) return false
  if (existsSync(indexPath)) return false
  renameSync(savedPath, indexPath)
  return true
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
    const main0 = document.querySelector('[data-radix-scroll-area-viewport]')
    if (main0) main0.scrollTop = 0
    window.scrollTo(0, 0)
    return true
  })()`).catch(() => undefined)
  await sleep(600)
  await enterProject(main, projectId)
  await openExistingSession(main, sessionId)
}
