// POO-339 升级兼容阶段 — 共享助手库。
// 场景：APPNAME-07（升级前生成的应用卡片 / 已固定的本机应用 / 已保存的空间应用，
// 升级后照常打开，不需要迁移）与 APPSKILL-10（升级后用户目录 genui.md 被新版本覆盖）。
// 本文件只放可复用助手：文档指纹与覆盖判定、首页「我的应用」读数与判定、会话卡片判定、
// 右栏页签与画布目标判定、提示/toast 快照判定、备份还原、换构建原地拉起、干净退出、
// conclude 判定（纯函数）。CLI 在 apps-refactor-upgrade.ts。
//
// 与 apps-refactor.ts 那套旅程的关系：只 import 已导出的助手（只读使用，不改那个文件）；
// 那边没导出的助手（按标题开会话等）在本文件自写一份。launch.ts 导出的
// resolveInstanceDir / stderrTail / extractDevToolsPort / commandLineOf / processesWithMarker
// 直接复用，不再本地重写。一次升级运行只有一个 run_id：restore 写 <E>/upgrade/run.json，
// 其余步沿用（startUpgradeRun / requireUpgradeRunId）；每次运行的各子命令都写
// <step>/result.json（开始时 status:'running' + run_id，任何结局都覆盖落盘），
// conclude-upgrade 用 run_id（含 run.json 持久化值）与构建 sha256 拒绝混批证据。
// 红线：CDP 求值表达式里不出现密码；落盘文字先过 redactSecrets；文件一律 0600；
// 证据目录必须在仓库之外；绝不按进程名杀进程，只按自己记下的 pid 收拾自己拉起的进程；
// 动实例之前先核对所有权（pid 活着且命令行带本实例标记）；实例/证据目录与备份目录
// 互不包含（真实路径比对）。
// 红线（升级特有）：不用 launch.ts 启动/stop 本实例（那会整目录删了重建）；
// 备份目录只读；config / credentials / home / user-data 四个目录是「升级前的用户数据」，
// 换构建时一个都不碰。

import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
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
  buildInstanceLedger,
  commandLineOf,
  extractDevToolsPort,
  LiveAdminError,
  processesWithMarker,
  resolveInstanceDir,
  stderrTail,
  type SessionInfo,
  writeInstanceLedger,
} from '../launch.ts'
import {
  ensureDir,
  enterProject,
  LABELS,
  readSessionPointer,
  writePrivateJson,
  type SessionPointer,
} from './apps-refactor-lib.ts'

// ------------------------------------------------------------------ 常量

export const LOG_PREFIX = '[apps-refactor-upgrade]'

/**
 * 本轮升级验收的固定素材。机器相关的路径与一次性构建 sha256 不再写死在源码默认值里：
 * 一律通过 CLI 参数（--instance-root、--backup-instance-dir、--new-build-root、
 * --wrapper-template、--expected-main-sha256）或下面 UPGRADE_ENV 列出的环境变量提供，
 * 缺了就是用法错误（退出码 2）。这里只保留与本机无关的场景素材。
 */
export const UPGRADE_DEFAULTS = {
  instance: 973,
  /** 工作副本实例根：CLI --instance-root 或环境变量 POO339_UPGRADE_INSTANCE_ROOT。 */
  instanceRoot: '',
  /** 旧版本数据的备份（只读来源）：CLI --backup-instance-dir 或 POO339_UPGRADE_BACKUP_DIR。 */
  backupInstanceDir: '',
  /** 新版本候选构建的工作树（只读）：CLI --new-build-root 或 POO339_UPGRADE_BUILD_ROOT。 */
  newBuildRoot: '',
  /** 新版启动包装脚本模板：CLI --wrapper-template 或 POO339_UPGRADE_WRAPPER_TEMPLATE。 */
  wrapperTemplate: '',
  /** 新构建 main.cjs 的期望 sha256：CLI --expected-main-sha256 或 POO339_UPGRADE_MAIN_SHA256。 */
  newMainSha256: '',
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

/** 机器相关素材的环境变量名（CLI 参数优先；README 的用法示例里有完整取值）。 */
export const UPGRADE_ENV = {
  instanceRoot: 'POO339_UPGRADE_INSTANCE_ROOT',
  backupDir: 'POO339_UPGRADE_BACKUP_DIR',
  buildRoot: 'POO339_UPGRADE_BUILD_ROOT',
  wrapperTemplate: 'POO339_UPGRADE_WRAPPER_TEMPLATE',
  mainSha256: 'POO339_UPGRADE_MAIN_SHA256',
} as const

/** 升级阶段用到的选择器（只收本阶段新用到的；其余复用 apps-refactor-lib 的 SELECTORS）。 */
export const UPGRADE_SELECTORS = {
  loginStep: '[data-testid="admin-login-step"]',
  // POO-430 Fix-B：home-apps-title 在 loading/失败相位被相位面抑制（U5），
  // 落点判定改用始终渲染的首页根节点 home-app-hub（相位无关）。
  homeHub: '[data-testid="home-app-hub"]',
  spaceSelectScreen: '[data-testid="product-space-select-screen"]',
  homeMyAppsCount: '[data-testid="home-my-apps-count"]',
  homeMyAppCard: '[data-testid="home-myapp-card"]',
  /** 空间保存行的「打开」按钮（testid 内嵌 member-app id，即卡片 data-identity-key）。 */
  homeMyAppOpen: (identity: string) => `[data-testid="home-myapp-open-${identity}"]`,
  /**
   * 顶层页签条里的普通页签（2026-12-12 dev@f12b7cec4 起的页签标识）：每个普通页签固定
   * `data-testid="topbar-tab"`，带 data-tab-id / data-tab-type / data-active；单例页签
   * （支付中心等）保留各自专用 testid，不带 topbar-tab。两种应用页签身份（源码事实）：
   * 本机应用（保存到本机）页签的 data-app-id = `gen-ui-app-<appId>`（GENUI_PINNED_APP_ID_PREFIX；
   * 页签自身的 data-tab-id 是打开时随机的 webapp-<uuid>，不是应用 id——2026-12-13 发版构建实跑确认）；
   * 空间保存行走 ProductSpaceAppLaunchBridge，data-tab-id = `product-space-app-<uuid>`
   * （每次随机，不能当身份），只能按 前缀 + data-tab-type="webapp" + 页签标题==应用名 对号。
   */
  topbarTab: '[data-testid="topbar-tab"]',
  /**
   * 通用确认框（components/ui/confirm-dialog.tsx；安装路径 POO-237 不弹它，只作兜底观察）。
   * 两种应用页签的对号规则不在选择器里（id 前缀 + 标题全等的组合选择器写不出全等），
   * 在纯函数 matchTopbarTabs 里，读者采集原始页签清单后套用。
   */
  confirmDialog: '[data-testid="confirm-dialog"], [role="dialog"], [role="alertdialog"]',
  confirmDialogAction: '[data-testid="confirm-dialog-action"]',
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
  /** 空间保存行的「打开」按钮 testid（home-myapp-open-<identity>）。 */
  space_open_testids?: string[]
  /** 分区正文摘录（写观察用）。 */
  section_text: string
}

/** 本机卡片本体（排除 open/remove 按钮元素）。 */
export function localCardTestids(reading: HomeMyAppsReading): string[] {
  return reading.local_entry_testids.filter((t) => !/^home-myapp-local-(open|remove)-/.test(t))
}

const SAVED_BADGE_PREFIX = 'home-myapp-badge-saved-'

/** 空间保存行（卡内带 home-myapp-badge-saved- 徽标的卡片）投影。 */
export interface SavedSpaceRow {
  /**
   * 行身份：卡片 data-identity-key 优先；缺属性时退回 saved 徽标尾段
   * （2026-12-12 实测两处与「打开」按钮尾段同键，但判定不再要求属性在场）。
   */
  identity: string
  /** 卡片文字（含徽标/按钮串；只用于与会话应用标题对号，绝不用于定位元素）。 */
  title: string
  /** 卡片是否真的带 data-identity-key。 */
  identity_attr_present: boolean
  badge_testids: string[]
}

/** 空间保存卡（卡内带 saved 徽标的卡片），行身份按 data-identity-key → 徽标尾段退化。 */
export function savedCards(reading: HomeMyAppsReading): SavedSpaceRow[] {
  return reading.cards
    .filter((card) => card.badge_testids.some((b) => b.startsWith(SAVED_BADGE_PREFIX)))
    .map((card) => {
      const identityAttr = card.identity.trim()
      const badgeTail = card.badge_testids
        .filter((b) => b.startsWith(SAVED_BADGE_PREFIX))
        .map((b) => b.slice(SAVED_BADGE_PREFIX.length))
        .find((t) => t.length > 0) ?? ''
      return {
        identity: identityAttr || badgeTail,
        title: card.title,
        identity_attr_present: identityAttr.length > 0,
        badge_testids: card.badge_testids,
      }
    })
    .filter((row) => row.identity.length > 0)
}

export interface SpaceRowSelection {
  status: 'selected' | 'ambiguous' | 'none'
  /** 选中行的 identity；ambiguous/none 一律 null（不点击任何行）。 */
  identity: string | null
  /** 选中行的「打开」按钮 testid（home-myapp-open-<identity>）。 */
  open_testid: string | null
  /** 选/不选的原因（SPACE_ROW_SELECTED / SPACE_ROW_AMBIGUOUS / SPACE_ROW_NONE + 明细）。 */
  reason: string
}

export interface SpaceRowExpectation {
  /** 会话里内嵌的空间应用 id（gen-ui app id；行 identity 与它相等时优先对号）。 */
  spaceAppId?: string | null
  /** 该应用的标题（与会话卡片同名；行文字含它且恰好一行时对号）。 */
  spaceTitle?: string | null
}

/**
 * 空间保存行的「打开」目标选择（纯函数，单测覆盖）。
 * 规矩（2026-12-12 实测：空间保存行的行身份是 member-app id（UUID），与会话内嵌应用的
 * gen-ui app id（app-*）不同名，页面上也没有两者的对照，所以「身份对应」只能是
 * identity 相等或标题唯一命中）：
 * 1. 行 identity === spaceAppId 的行恰好一行 → 选它（身份对号优先）；
 * 2. 行文字含 spaceTitle 的行恰好一行 → 选它（标题唯一命中）；
 * 3. 对应不上且恰好只有一行 → 选它（唯一行无需消歧）；
 * 4. 其余（多行且对不上 / 对出多行）→ ambiguous——绝不按标题取第一行、绝不点击。
 */
export function selectSpaceRow(rows: SavedSpaceRow[], expected: SpaceRowExpectation): SpaceRowSelection {
  if (rows.length === 0) {
    return {
      status: 'none',
      identity: null,
      open_testid: null,
      reason: 'SPACE_ROW_NONE: 首页没有空间保存行（没有 saved 徽标或行 identity），「打开」无从点起',
    }
  }
  const byIdentity = expected.spaceAppId ? rows.filter((row) => row.identity === expected.spaceAppId) : []
  const byTitle = expected.spaceTitle ? rows.filter((row) => row.title.includes(expected.spaceTitle ?? '')) : []
  const pick = (row: SavedSpaceRow, how: string): SpaceRowSelection => ({
    status: 'selected',
    identity: row.identity,
    open_testid: `home-myapp-open-${row.identity}`,
    reason: `SPACE_ROW_SELECTED: ${how}（identity=${row.identity}）`,
  })
  if (byIdentity.length === 1) return pick(byIdentity[0]!, `行 identity 与会话空间应用（${expected.spaceAppId}）相等`)
  if (byTitle.length === 1) return pick(byTitle[0]!, `行文字唯一命中会话空间应用标题「${expected.spaceTitle}」`)
  if (rows.length === 1) return pick(rows[0]!, '空间保存行恰好一张（无需消歧）')
  return {
    status: 'ambiguous',
    identity: null,
    open_testid: null,
    reason: `SPACE_ROW_AMBIGUOUS: 空间保存行 ${rows.length} 张，按身份（${expected.spaceAppId ?? '未知'}）命中 ${byIdentity.length} 行、按标题（${expected.spaceTitle ?? '未知'}）命中 ${byTitle.length} 行，无法确定唯一打开目标，不点击`,
  }
}

export interface HomeMyAppsJudgment {
  passed: boolean
  local_present: boolean
  local_open_present: boolean
  /** 至少渲染出一张空间保存行（有 saved 徽标或行 identity 即算）。 */
  saved_present: boolean
  saved_rows: SavedSpaceRow[]
  /** 打开目标的选择结果（selectSpaceRow；ambiguous/none 时不点击，打开步记 not_run）。 */
  space_row: SpaceRowSelection
  /** 选中行的「打开」按钮在否；没选中行时为 null（无从核对，不参与 passed）。 */
  space_open_present: boolean | null
  /** 每条行身份恰好出现一次（无重复、无空身份）。 */
  identity_unique: boolean
  local_title_seen: boolean
  count_matches: boolean
  observed: string
}

/**
 * 首页「我的应用」分区判定（纯函数，单测覆盖）。
 * DOM 事实（2026-12-12 候选构建 HomePage.tsx）：本机项 testid 内嵌 gen-ui-app-<appId>；
 * 空间保存行是 data-testid="home-myapp-card" 卡片，data-identity-key、saved 徽标尾段与
 * 打开按钮尾段都键在 member-app id 上（属性可能缺席，此时按徽标尾段对号）。所以：
 * - 本机项按 testid 是否包含 appId 对号，「打开」按钮同理；
 * - saved_present = 至少一张空间保存行（有 saved 徽标或行 identity 即算），不再要求
 *   data-identity-key 在场或按标题钉住（旧口径在真实数据上必然 saved_present=false）；
 * - 打开目标走 selectSpaceRow（身份/标题唯一对应 → 唯一行兜底 → 否则 ambiguous 不点击）；
 * - 本机项标题必须出现在分区正文（localTitleSeen）；
 * - 计数徽标 = 本机卡数 + 空间保存卡数。
 */
export function judgeHomeMyApps(
  reading: HomeMyAppsReading,
  expected: { local: string; space: string; localTitle: string; spaceTitle: string },
): HomeMyAppsJudgment {
  const localCardsNow = localCardTestids(reading)
  const localPresent = localCardsNow.some((t) => t.includes(expected.local))
  const localOpenPresent = reading.local_open_testids.some((t) => t.includes(expected.local))
  const rows = savedCards(reading)
  const savedPresent = rows.length > 0 || reading.saved_badge_testids.length > 0
  const identities = rows.map((row) => row.identity)
  const identityUnique = rows.length > 0 && identities.every((id) => id.length > 0) && new Set(identities).size === identities.length
  const spaceRow = selectSpaceRow(rows, { spaceAppId: expected.space, spaceTitle: expected.spaceTitle })
  const spaceOpenPresent = spaceRow.identity !== null
    ? (reading.space_open_testids ?? []).includes(`home-myapp-open-${spaceRow.identity}`)
    : null
  const localTitleSeen = reading.section_text.includes(expected.localTitle)
  const expectedCount = localCardsNow.length + rows.length
  const countBadge = reading.count_badge === null ? null : Number.parseInt(reading.count_badge, 10)
  const countMatches = countBadge !== null && !Number.isNaN(countBadge) && countBadge === expectedCount
  const passed = reading.section_present && localPresent && localOpenPresent && savedPresent
    && (spaceOpenPresent === null || spaceOpenPresent === true)
    && identityUnique && localTitleSeen && countMatches
  const missingAttr = rows.filter((row) => !row.identity_attr_present).length
  const observed = [
    `分区${reading.section_present ? '在' : '缺失'}`,
    `本机项（${expected.local}）=${localPresent ? '在' : '缺'}，「打开」按钮=${localOpenPresent ? '在' : '缺'}，标题「${expected.localTitle}」${localTitleSeen ? '见' : '未见'}于分区正文`,
    `空间保存行 ${rows.length} 张${missingAttr > 0 ? `（${missingAttr} 行不带 data-identity-key，按徽标尾段对号）` : ''}（badge=${reading.saved_badge_testids.join('、') || '无'}）`,
    `打开目标=${spaceRow.reason}`,
    `选中行的「打开」按钮=${spaceOpenPresent === null ? '未核对（没选中行）' : spaceOpenPresent ? '在' : '缺'}`,
    `行身份恰好一条=${identityUnique ? '是' : '否'}（保存行 ${rows.length} 张）`,
    `计数徽标=${reading.count_badge ?? '无'}，本机 ${localCardsNow.length} 张 + 空间 ${rows.length} 张 = 期望 ${expectedCount}`,
  ].join('；')
  return {
    passed,
    local_present: localPresent,
    local_open_present: localOpenPresent,
    saved_present: savedPresent,
    saved_rows: rows,
    space_row: spaceRow,
    space_open_present: spaceOpenPresent,
    identity_unique: identityUnique,
    local_title_seen: localTitleSeen,
    count_matches: countMatches,
    observed,
  }
}

// ------------------------------------------------------------------ 纯函数：会话内应用卡片判定（APPNAME-07 之二）

export interface SessionWebviewFact {
  appId: string | null
  src_tail: string
  /** scoped reader 附带：src 的 poloSession 是否就是目标会话。缺省（旧调用方）按真处理。 */
  session_match?: boolean
  /** scoped reader 附带：webview 在 DOM 里 checkVisibility() 为真。缺省按真处理。 */
  visible?: boolean
  /** scoped reader 附带：该卡片容器自身的文字。有值时错误文字只按卡片找，不看历史会话原文。 */
  card_text?: string
}

/** 页面原始 webview 读数（scoped 过滤之前）。 */
export interface RawWebviewFact {
  app_id: string | null
  src_tail: string
  session_id: string | null
  visible: boolean
  card_text: string
}

export interface RawPlaceholderFact {
  app_id: string
  visible: boolean
}

export interface InlineCardsReading {
  webviews: SessionWebviewFact[]
  placeholders: string[]
  text: string
}

/**
 * 把全量 webview 读数过滤成「本会话且可见」的内嵌卡片事实（纯函数，单测覆盖）。
 * 只留 src 带 poloSession=<sessionId> 且 checkVisibility() 为真的 webview——
 * 之前直接用全量清单，早先步骤打开的应用页签一直挂在 DOM 里（隐藏），
 * 让「内嵌」变成空洞的真。占位条同样只收可见的。
 */
export function scopeInlineCards(
  raw: { webviews: RawWebviewFact[]; placeholders?: RawPlaceholderFact[]; text?: string },
  sessionId: string,
): InlineCardsReading {
  const webviews: SessionWebviewFact[] = raw.webviews
    .map((w) => ({
      appId: w.app_id,
      src_tail: w.src_tail,
      session_match: w.session_id === sessionId,
      visible: w.visible,
      card_text: w.card_text,
    }))
    .filter((w) => w.session_match === true && w.visible === true)
  const placeholders = (raw.placeholders ?? []).filter((p) => p.visible).map((p) => p.app_id)
  return { webviews, placeholders, text: raw.text ?? '' }
}

/** 等读数稳定：连续两次一致就返回（短轮询），超时返回最后一份（决策交给判定函数）。 */
export async function waitForStableRead<T>(read: () => Promise<T>, timeoutMs = 8000, intervalMs = 600): Promise<T> {
  const signature = (value: T): string => JSON.stringify(value)
  const deadline = Date.now() + timeoutMs
  let last = await read()
  let lastSignature = signature(last)
  while (Date.now() < deadline) {
    await sleep(intervalMs)
    const next = await read()
    const nextSignature = signature(next)
    if (nextSignature === lastSignature) return next
    last = next
    lastSignature = nextSignature
  }
  return last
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
 * 每个指定 appId 都有本会话且可见的 webview、没有（可见的）占位条、
 * 卡片自身文字没有「此应用无法加载」类错误。
 * 错误文字的作用域：任一 webview 带了 card_text（scoped reader 恒带）就只看卡片文字，
 * 历史会话原文（threadText）不参与匹配；没有 card_text 的旧调用方才退回全文匹配。
 */
export function judgeSessionCards(
  webviews: SessionWebviewFact[],
  placeholders: string[],
  threadText: string,
  expected: { local: string; space: string },
): SessionCardsJudgment {
  const inline = (appId: string): boolean =>
    webviews.some((w) =>
      w.appId === appId
      && (w.session_match === undefined || w.session_match)
      && (w.visible === undefined || w.visible))
    && !placeholders.includes(appId)
  const localInline = inline(expected.local)
  const spaceInline = inline(expected.space)
  const cardTexts = webviews.map((w) => w.card_text).filter((t): t is string => typeof t === 'string')
  const errorScope = cardTexts.length > 0 ? cardTexts.join('\n') : threadText
  const errorMatches = [...new Set((errorScope.match(APP_LOAD_ERROR_PATTERN) ?? []).slice(0, 5))]
  const errorFound = errorMatches.length > 0
  const passed = localInline && spaceInline && !errorFound
  const seenIds = webviews.map((w) => w.appId).filter(Boolean)
  const observed = [
    `作用域内 webview ${webviews.length} 个（${seenIds.join('、') || '无'}；只按本会话且可见计）`,
    `本机应用内嵌=${localInline ? '是' : '否'}，空间应用内嵌=${spaceInline ? '是' : '否'}`,
    `占位条=${placeholders.length > 0 ? placeholders.join('、') : '无'}`,
    `加载错误文字=${errorFound ? errorMatches.join('、') : '无'}（匹配范围=${cardTexts.length > 0 ? '各卡片自身' : '线程全文（旧口径）'}）`,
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

// ------------------------------------------------------------------ 纯函数：「打开」点击后的证据判定（首页本机项 / 空间行共用）

/** Target.getTargets 的只读投影（比较用，target_id 是锚）。 */
export interface AppOpenTargetFact {
  type: string
  target_id: string
  url: string
}

/**
 * 顶层应用页签的身份匹配方式（源码事实，两套对号规则）：
 * - 本机应用（会话里点过「保存到本机」）：TabShell openApp 建固定 id 的页签，
 *   `data-tab-id = gen-ui-app-<appId>`（GENUI_PINNED_APP_ID_PREFIX），按属性精确对号；
 * - 空间保存行（HomePage.handleOpenMyApp → ProductSpaceAppLaunchBridge）：页签
 *   `id = createTabId('product-space-app')`（每次随机，不能当身份），data-tab-type="webapp"、
 *   标题 = 应用名——只能按 前缀 `product-space-app-` + 类型 + 标题==期望应用名 对号，
 *   且要求该匹配在页签条里唯一（同名多条 → 无法确定，记 not_run）。
 */
export type AppOpenTabIdentity =
  | { kind: 'gen-ui-app'; appId: string }
  | { kind: 'product-space-app'; title: string }

/**
 * 顶层页签条事实（页签标识来自 dev@f12b7cec4：普通页签固定 `data-testid="topbar-tab"`，
 * 带 data-tab-id / data-tab-type / data-active）。匹配按 AppOpenTabIdentity 的规则
 * 在读者里算好，判定只消费结果。
 */
export interface AppOpenTopTabFact {
  /** 页面里读得到 topbar-tab 页签；读不到 = 构建不带页签标识 → not_run。 */
  strip_readable: boolean
  /** 至少一枚页签带 data-app-id；都没有 = 构建早于应用标识，gen-ui 对号不了 → not_run。 */
  app_ids_readable: boolean
  /** 按 identity 规则对上的应用页签（data-tab-id 清单）。 */
  matched_tab_ids: string[]
  /** 对上的页签里 data-active="true" 的个数。 */
  active_matched_count: number
  /** 对号无法唯一（空间路径：同名应用页签多条）→ 该步记 not_run，不判 failed。 */
  identity_ambiguous: boolean
}

/** 「打开」点击后的 DOM 事实。 */
export interface AppOpenDomFact {
  /** 顶层页签条与应用页签（路径 a 用，按 data 属性对号，不看标题文字）。 */
  top_tab: AppOpenTopTabFact
  /** 右栏应用页签（aria-selected=true 的 browser-area-tab）可及文字命中应用标题（路径 b 用）。 */
  active_tab_title_hit: boolean
  /** 右栏原生载体占位（native-canvas-surface）在（路径 b 用）。 */
  native_surface: boolean
  /** 内容区当前可见（checkVisibility）且 src 命中应用标识的 webview（路径 b 用）。 */
  visible_webview_hit: boolean
}

export interface AppOpenToastFact {
  /** sonner toast 的 data-type（error/success/...；读不到为 null）。 */
  type: string | null
  text: string
}

/** guest（应用本体）健康投影：判定「新的 webview 目标加载了该应用」用。 */
export interface AppOpenGuestFact {
  /** guest 健康检查附着的目标（没附着任何目标为 null）。 */
  target_id: string | null
  /** guest 文档标题命中应用标题。 */
  title_seen: boolean
}

export interface AppOpenJudgment {
  passed: boolean
  /** 哪条路径通过：'top_tab'（顶层应用页签 + 目标证据）| 'pane_tab'（右栏页签 + 载体 + webview）| null。 */
  via: 'top_tab' | 'pane_tab' | null
  /** 无法判定（页签条读不到 / 应用页签对号不唯一）且右栏路径也不成立 → 记 not_run（不判 failed）。 */
  not_run: boolean
  /** not_run 的两档机器码：页签条读不到 / 同名应用页签多条（空间路径）。 */
  not_run_code: 'TOPBAR_TAB_STRIP_NOT_READABLE' | 'SPACE_TAB_AMBIGUOUS' | null
  not_run_reason: string | null
  top_tab_active: boolean
  pane_tab_active: boolean
  target_seen: boolean
  new_target_seen: boolean
  error_toast: boolean
  matched_url_tail: string | null
  observed: string
}

const APP_OPEN_TARGET_TYPES = new Set(['webview', 'page', 'iframe'])

const matchesAppNeedle = (fact: AppOpenTargetFact, appId: string): boolean =>
  APP_OPEN_TARGET_TYPES.has(fact.type) && fact.url.includes(`/genui-apps/${appId}/index.html`)

const identityRuleText = (identity: AppOpenTabIdentity): string => identity.kind === 'gen-ui-app'
  ? `data-app-id=gen-ui-app-${identity.appId}`
  : 'data-tab-id 以 product-space-app- 开头 + data-tab-type=webapp + 页签标题==应用名'

/**
 * 「打开」点击前后的判定（纯函数，单测覆盖；首页本机项与空间保存行共用一套规则，
 * 按 AppOpenTabIdentity 分两种页签身份）。
 * 通过 = 两条路径二选一，且没有错误 toast：
 * (a) 顶层应用页签按身份规则对上且唯一、且是当前页签（data-active="true"），并且有目标证据：
 *     - gen-ui-app（本机应用）：URL 命中 `/genui-apps/<appId>/index.html` 的目标在
 *       （新目标，或点击前就在——它的 guest 健康由调用方另查、必须通过才算），
 *       或点击后**新**出现目标的 guest 文档标题命中；
 *     - product-space-app（空间保存行）：地址是本机运行时 `http://127.0.0.1:<port>/…` 或
 *       web_url，没有 /genui-apps/ 路径——接受「点击后新出现的 webview/page 目标」或
 *       「附着目标的 guest 文档标题命中」（复用已有页签、没有新目标时就靠后者）；
 *       guest 健康由调用方另查且必须通过。
 * (b) 右栏应用页签激活（browser-area-tab-*）+ 原生载体在 + 可见 webview 命中。
 * 都不成立：同名应用页签多条（空间路径对号不唯一）→ not_run（SPACE_TAB_AMBIGUOUS）；
 * 读不到任何 topbar-tab → not_run（TOPBAR_TAB_STRIP_NOT_READABLE）；两者都不判 failed。
 */
export function judgeAppOpen(
  before: AppOpenTargetFact[],
  after: AppOpenTargetFact[],
  app: { appId: string; title: string; tabIdentity: AppOpenTabIdentity },
  dom: AppOpenDomFact,
  toasts: AppOpenToastFact[],
  guest: AppOpenGuestFact | null = null,
): AppOpenJudgment {
  const beforeIds = new Set(before.map((t) => t.target_id))
  const identity = app.tabIdentity
  const genUi = identity.kind === 'gen-ui-app'
  // 顶层应用页签：按身份规则对上恰好一条，且它是当前页签。
  const appTabActive = dom.top_tab.matched_tab_ids.length === 1 && dom.top_tab.active_matched_count > 0
  // 目标证据：gen-ui 按 /genui-apps/ 路径对号；空间没有该路径，按「新目标或 guest 标题命中」。
  const needleTargets = genUi ? after.filter((t) => matchesAppNeedle(t, app.appId)) : []
  const targetSeen = needleTargets.length > 0
  const newNeedle = needleTargets.find((t) => !beforeIds.has(t.target_id)) ?? null
  const newAppTypeTarget = after.find((t) => APP_OPEN_TARGET_TYPES.has(t.type) && !beforeIds.has(t.target_id)) ?? null
  const newTargetSeen = genUi ? newNeedle !== null : newAppTypeTarget !== null
  const errorToast = toasts.some((t) => t.type === 'error' || APP_LOAD_ERROR_PATTERN.test(t.text))
  const errorToastNote = errorToast
    ? toasts.filter((t) => t.type === 'error' || APP_LOAD_ERROR_PATTERN.test(t.text)).map((t) => t.text.slice(0, 40)).join('、')
    : '无'
  const paneTabEvidence = dom.active_tab_title_hit && dom.native_surface && dom.visible_webview_hit
  // guest 文档标题命中（附着目标须是 webview/page 类型）。复用已有页签（无新目标）就靠它。
  const guestOnAppTypeTarget = Boolean(guest?.target_id
    && after.some((t) => t.target_id === guest.target_id && APP_OPEN_TARGET_TYPES.has(t.type)))
  const guestTitleHit = Boolean(guest && guest.title_seen && guestOnAppTypeTarget)
  const guestTitleHitOnNew = Boolean(guestTitleHit && guest?.target_id && !beforeIds.has(guest.target_id))
  const targetEvidence = genUi ? (targetSeen || guestTitleHitOnNew) : (newTargetSeen || guestTitleHit)
  const topTabEvidence = appTabActive && targetEvidence
  const matchedUrlTail = newNeedle ? newNeedle.url.slice(-120) : (newAppTypeTarget && !genUi ? newAppTypeTarget.url.slice(-120) : null)
  const tabNote = `顶层应用页签=${dom.top_tab.matched_tab_ids.length}个（规则=${identityRuleText(identity)}），其中当前激活=${dom.top_tab.active_matched_count}个，页签条=${dom.top_tab.strip_readable ? '可读' : '读不到'}`
  const targetNote = genUi
    ? `应用目标（/genui-apps/ 路径）=${targetSeen ? '在' : '缺'}（新=${newTargetSeen ? '在' : '缺'}${newNeedle ? `，${newNeedle.url.slice(-100)}` : ''}）；新目标 guest 标题命中=${guestTitleHitOnNew ? '是' : '否'}`
    : `应用目标（本机运行时/web_url）=${newTargetSeen ? '有新目标' : '无新目标'}${newAppTypeTarget ? `（${newAppTypeTarget.url.slice(-100)}）` : ''}；guest 文档标题命中（复用已有页签的证据）=${guestTitleHit ? '是' : '否'}`
  const guestNote = guest
    ? (guestOnAppTypeTarget ? '' : '（guest 未附着到 webview/page 目标）')
    : '（未附着 guest）'
  const base = {
    via: (topTabEvidence ? 'top_tab' : paneTabEvidence ? 'pane_tab' : null) as 'top_tab' | 'pane_tab' | null,
    top_tab_active: appTabActive,
    pane_tab_active: paneTabEvidence,
    target_seen: genUi ? targetSeen : newTargetSeen || Boolean(guestTitleHit),
    new_target_seen: newTargetSeen,
    error_toast: errorToast,
  }
  if (paneTabEvidence) {
    return {
      ...base,
      matched_url_tail: matchedUrlTail,
      passed: !errorToast,
      not_run: false,
      not_run_code: null,
      not_run_reason: null,
      observed: [
        `右栏页签激活+原生载体+可见 webview 命中「${app.title}」=是（页签=${dom.active_tab_title_hit ? '见' : '未见'}，载体=${dom.native_surface ? '在' : '缺'}，webview=${dom.visible_webview_hit ? '见' : '未见'}）`,
        tabNote,
        targetNote,
        `错误 toast=${errorToastNote}`,
      ].join('；'),
    }
  }
  if (dom.top_tab.identity_ambiguous) {
    return {
      ...base,
      matched_url_tail: matchedUrlTail,
      passed: false,
      via: null,
      not_run: true,
      not_run_code: 'SPACE_TAB_AMBIGUOUS',
      not_run_reason: `顶层页签条里同名应用页签多条（product-space-app- 前缀且标题都是「${app.title}」），无法唯一对号${errorToast ? `；错误 toast=${errorToastNote}` : ''}`,
      observed: `同名应用页签多条（规则=${identityRuleText(identity)}，对上 ${dom.top_tab.matched_tab_ids.length} 个）→ not_run（不判 failed，不确认归属）；${targetNote}；右栏路径=否（页签=${dom.active_tab_title_hit ? '见' : '未见'}，载体=${dom.native_surface ? '在' : '缺'}，webview=${dom.visible_webview_hit ? '见' : '未见'}）；错误 toast=${errorToastNote}`,
    }
  }
  if (!dom.top_tab.strip_readable || (identity.kind === 'gen-ui-app' && !dom.top_tab.app_ids_readable)) {
    // 两种读不到要分开说：真没有 topbar-tab 元素，vs 元素在但都不带 data-app-id
    //（旧构建）——文案与 DOM 事实一致，不误导人工复核。
    const stripMissing = !dom.top_tab.strip_readable
    const reason = stripMissing
      ? `构建不带页签标识（页面里没有任何 [data-testid="topbar-tab"]），顶层页签路径无法判定`
      : `页签元素在但都不带 data-app-id（构建早于应用标识），本机应用页签无法按应用对号，顶层页签路径无法判定`
    const stripNote = stripMissing
      ? '顶层页签条=读不到（没有任何 topbar-tab 元素）→ not_run（不判 failed）'
      : `顶层页签条=可读但元素都不带 data-app-id（旧构建，应用页签无法按应用对号）→ not_run（不判 failed）`
    return {
      ...base,
      matched_url_tail: matchedUrlTail,
      passed: false,
      via: null,
      not_run: true,
      not_run_code: 'TOPBAR_TAB_STRIP_NOT_READABLE',
      not_run_reason: `${reason}${errorToast ? `；错误 toast=${errorToastNote}` : ''}`,
      observed: `${stripNote}；${targetNote}；右栏路径=否（页签=${dom.active_tab_title_hit ? '见' : '未见'}，载体=${dom.native_surface ? '在' : '缺'}，webview=${dom.visible_webview_hit ? '见' : '未见'}）；错误 toast=${errorToastNote}`,
    }
  }
  return {
    ...base,
    matched_url_tail: matchedUrlTail,
    passed: topTabEvidence && !errorToast,
    not_run: false,
    not_run_code: null,
    not_run_reason: null,
    observed: [
      tabNote,
      targetNote + guestNote,
      `右栏页签激活+原生载体+可见 webview=否（页签=${dom.active_tab_title_hit ? '见' : '未见'}，载体=${dom.native_surface ? '在' : '缺'}，webview=${dom.visible_webview_hit ? '见' : '未见'}）`,
      `错误 toast=${errorToastNote}`,
    ].join('；'),
  }
}

/**
 * 从点击后的目标清单里挑 guest 健康检查的附着对象（纯函数，单测覆盖）。
 * gen-ui-app 模式：新出现的应用 URL 目标 → 任一应用 URL 目标 → 新出现的 webview/page 目标。
 * product-space-app 模式：地址是本机运行时 `http://127.0.0.1:<port>/…` 或 web_url，
 * 没有 /genui-apps/ 路径——新出现的应用 URL 目标（兼容未来）→ 任一应用 URL 目标 →
 * 新出现的 webview/page 目标（fresh launch）→ 任一 `http://127.0.0.1:` 目标（复用已有
 * 页签时没有新目标，就附着它）；是否真是该应用由 guest 文档标题裁决。
 */
export function pickAppOpenGuestFact(
  before: AppOpenTargetFact[],
  after: AppOpenTargetFact[],
  appId: string,
  identity: AppOpenTabIdentity,
): AppOpenTargetFact | null {
  const beforeIds = new Set(before.map((t) => t.target_id))
  const isAppType = (t: AppOpenTargetFact): boolean => APP_OPEN_TARGET_TYPES.has(t.type)
  const hasNeedle = (t: AppOpenTargetFact): boolean => isAppType(t) && t.url.includes(`/genui-apps/${appId}/index.html`)
  const isRuntimeHttp = (t: AppOpenTargetFact): boolean => isAppType(t) && t.url.startsWith('http://127.0.0.1:')
  return after.find((t) => hasNeedle(t) && !beforeIds.has(t.target_id))
    ?? after.find(hasNeedle)
    ?? after.find((t) => isAppType(t) && !beforeIds.has(t.target_id))
    ?? (identity.kind === 'product-space-app' ? after.find(isRuntimeHttp) ?? null : null)
}

// ------------------------------------------------------------------ 纯函数：guest（应用本体）健康判定

/** 附着到 guest 目标后读到的一次健康事实。 */
export interface GuestHealthFact {
  app_id: string | null
  ready_state: string
  protocol: string
  body_chars: number
  title: string
  body_head: string
}

export interface GuestHealthJudgment {
  passed: boolean
  complete: boolean
  not_error_page: boolean
  has_body: boolean
  /** 期望标题是否在 guest 里见到（不知道期望标题时为 null，不影响 passed）。 */
  title_seen: boolean | null
  observed: string
}

/**
 * guest（webview 目标）内部健康判定（纯函数，单测覆盖）：
 * document.readyState === 'complete'、location.protocol !== 'chrome-error:'、
 * 正文非空；期望标题已知时还要求标题或正文开头见到它。错误页或空白正文必须判失败。
 */
export function judgeGuestHealth(fact: GuestHealthFact, expectedTitle?: string | null): GuestHealthJudgment {
  const complete = fact.ready_state === 'complete'
  const notErrorPage = fact.protocol !== 'chrome-error:'
  const hasBody = fact.body_chars > 0
  const titleSeen = expectedTitle ? fact.title.includes(expectedTitle) || fact.body_head.includes(expectedTitle) : null
  const passed = complete && notErrorPage && hasBody && (titleSeen === null || titleSeen)
  const observed = [
    `readyState=${fact.ready_state || '(空)'}`,
    `protocol=${fact.protocol || '(空)'}`,
    `正文 ${fact.body_chars} 字`,
    expectedTitle ? `期望标题「${expectedTitle}」${titleSeen ? '见' : '未见'}于 guest` : '期望标题未知，不参与判定',
  ].join('；')
  return { passed, complete, not_error_page: notErrorPage, has_body: hasBody, title_seen: titleSeen, observed }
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
  /** toast 明细（data-type + 文字），供「打开」步判定错误 toast。 */
  toast_details?: Array<{ type: string | null; text: string }>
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

/** 汇总各阶段的提示读数（纯函数，单测覆盖）。一份读数都没有 → 不判过（没有证据 ≠ 通过）。 */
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
  const hasReadings = readings.length > 0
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
  if (!hasReadings) parts.push('[无读数] 一份提示快照都没有，不能判过')
  const observed = `${parts.join('  ；  ')}（汇总：迁移=${migrationFound ? '有' : '无'}，alert ${alerts.length} 条，toast ${toasts.length} 条，「画布」界面 ${canvasUiHits.length} 处 / 会话内容 ${canvasThreadHits.length} 处 / 隐藏页签 ${canvasHiddenHits.length} 处）`
  return {
    passed: hasReadings && !migrationFound && alerts.length === 0 && toasts.length === 0 && !canvasFound,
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

/** 「打开应用」步（本机项 / 空间行共用）在结论输入里的投影。 */
export interface AppOpenOutcome {
  passed: boolean
  target_seen: boolean
  new_target_seen?: boolean
  /** 顶层应用页签当前且激活（topbar-tab + data-app-id=gen-ui-app-<appId> + data-active="true"）。 */
  top_tab_active?: boolean
  /** 右栏路径成立（页签激活 + 原生载体 + 可见 webview）。 */
  pane_tab_active?: boolean
  error_toast?: boolean
  /**
   * 三档结论：'not_run' = 旅程限制/数据不足（空间行无法消歧、构建不带页签标识等），
   * 结论按未跑记，不判 failed。缺省（旧证据没有 status 字段）按 passed 推导。
   */
  status?: 'passed' | 'failed' | 'not_run'
  code?: string | null
}

export interface UpgradeVerifyOutcome extends UpgradeStepOutcome {
  doc_override?: DocOverrideJudgment
  docs_sync?: DocsSyncReading
  home_my_apps?: HomeMyAppsJudgment
  local_app_open?: AppOpenOutcome
  space_app_open?: AppOpenOutcome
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

/** conclude-upgrade 的 run 身份输入（quit 缺席用 undefined，present 但没写 run_id 用 null）。 */
export interface RunIdentityInputs {
  restore_run_id?: string | null
  switch_run_id?: string | null
  verify_run_id?: string | null
  quit_run_id?: string | null
  switch_main_sha256?: string | null
  verify_main_sha256?: string | null
  /**
   * `<E>/upgrade/run.json` 持久化的 run_id（restore 写、其余步沿用）。
   * 在场时四步结果都必须等于它；缺省（run.json 不在）只做四步互相对账。
   */
  persisted_run_id?: string | null
}

export interface RunIdentityJudgment {
  consistent: boolean
  problems: string[]
}

/**
 * 混批证据拒绝（纯函数，单测覆盖）：restore / switch / verify（quit 在场时也算）
 * 的 result.json 必须带同一个 run_id；verify 记录的构建 sha256 必须等于 switch 观测的
 * observed_main_sha256；给了 persisted_run_id（run.json 在场）时四步都必须等于它。
 * 任一不满足 → consistent=false（conclude 直接报错，不给 passed）。
 */
export function judgeRunIdentity(inputs: RunIdentityInputs): RunIdentityJudgment {
  const problems: string[] = []
  const required: Array<[string, string | null | undefined]> = [
    ['restore', inputs.restore_run_id],
    ['switch', inputs.switch_run_id],
    ['verify', inputs.verify_run_id],
  ]
  const present: string[] = []
  for (const [name, id] of required) {
    if (!id) problems.push(`${name}/result.json 缺 run_id`)
    else present.push(id as string)
  }
  if (new Set(present).size > 1) {
    problems.push(`run_id 不一致：${[...new Set(present)].join('、')}`)
  }
  if (inputs.quit_run_id === null) {
    problems.push('quit/result.json 在场但没有 run_id')
  } else if (typeof inputs.quit_run_id === 'string' && present.length > 0 && !present.includes(inputs.quit_run_id)) {
    problems.push(`quit/result.json 的 run_id 与 restore/switch/verify 不一致（${inputs.quit_run_id.slice(0, 8)}…）`)
  }
  const persisted = inputs.persisted_run_id
  if (persisted) {
    const stepIds: Array<[string, string | null | undefined]> = [
      ...required,
      ['quit', inputs.quit_run_id],
    ]
    for (const [name, id] of stepIds) {
      if (typeof id === 'string' && id && id !== persisted) {
        problems.push(`${name}/result.json 的 run_id 与 run.json 持久化的不一致（${id.slice(0, 8)}… vs ${persisted.slice(0, 8)}…）`)
      }
    }
  }
  const switchSha = inputs.switch_main_sha256
  const verifySha = inputs.verify_main_sha256
  if (!switchSha) problems.push('switch/result.json 缺 observed_main_sha256')
  if (!verifySha) problems.push('verify/result.json 缺 build_main_sha256')
  if (switchSha && verifySha && switchSha !== verifySha) {
    problems.push(`verify 的构建 sha256 与 switch 观测值不一致（${verifySha.slice(0, 12)} vs ${switchSha.slice(0, 12)}）`)
  }
  return { consistent: problems.length === 0, problems }
}

/**
 * conclude-upgrade 的判定（纯函数，单测覆盖）。
 * 规矩：只有正向证据才 passed；restore / switch 没跑成或证据缺项 → not_run（附原因）；
 * 有正向证据但事实不符 → failed——一部分明确不过、另一部分缺证据时，结论是 failed
 * 不是 not_run（clear failure 优先）；**子判定记 not_run（旅程限制/数据不足，如空间行
 * 无法消歧、构建不带页签标识）不判 failed**——没有失败项时按 not_run 记，附每个子判定
 * 的状态方便人工复核。「升级后需要重新登录」不混进通过判定，作为 side fact 单列
 * （见 buildConclusionsOutput）。
 */
export function judgeUpgradeConclusions(inputs: UpgradeConcludeInputs): Record<'APPNAME-07' | 'APPSKILL-10', UpgradeConclusion> {
  const gate = (label: string): string | null => {
    if (!inputs.restore?.ran) return 'restore 未跑'
    if (inputs.restore.ok !== true) return `restore 没跑成（${inputs.restore.code ?? '结果不一致'}）`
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
    const docsSync = inputs.verify.docs_sync
    const docsNote = docsSync
      ? `docs_sync=参考（用户目录 ${docsSync.user_docs_total} 个文档里 ${docsSync.matched_new_build} 个与新构建一致）`
      : 'docs_sync=（缺）'
    appskill10 = {
      scenario_id: 'APPSKILL-10',
      status: doc.passed ? 'passed' : 'failed',
      observed: `doc_override=${doc.passed ? '过' : '不过'}（${doc.observed}）；${docsNote}`,
      evidence: ['verify/result.json', 'restore/result.json'],
    }
  }

  // ---- APPNAME-07：升级前的应用（本机固定 / 空间保存 / 会话卡片 / 右栏）升级后照常打开
  let appname07: UpgradeConclusion
  const gate07 = gate('APPNAME-07')
  if (gate07) {
    appname07 = { scenario_id: 'APPNAME-07', status: 'not_run', observed: gate07, evidence: [] }
  } else {
    const verify = inputs.verify!
    const describeOpen = (open: AppOpenOutcome | undefined): string => open
      ? `新目标=${open.new_target_seen === undefined ? '?' : open.new_target_seen ? '在' : '缺'}，顶层页签激活=${open.top_tab_active === undefined ? '?' : open.top_tab_active ? '是' : '否'}，右栏页签=${open.pane_tab_active === undefined ? '?' : open.pane_tab_active ? '是' : '否'}，错误toast=${open.error_toast === undefined ? '?' : open.error_toast ? '有' : '无'}${open.code ? `（${open.code}）` : ''}`
      : '（缺）'
    type PartStatus = 'passed' | 'failed' | 'not_run' | undefined
    const openPartStatus = (open: AppOpenOutcome | undefined): PartStatus =>
      open === undefined ? undefined : open.status ?? (open.passed ? 'passed' : 'failed')
    const boolPartStatus = (part: { passed?: boolean } | undefined): PartStatus =>
      part === undefined || part.passed === undefined ? undefined : part.passed ? 'passed' : 'failed'
    const parts: Array<{ name: string; status: PartStatus; observed: string }> = [
      { name: 'home_my_apps', status: boolPartStatus(verify.home_my_apps), observed: verify.home_my_apps?.observed ?? '（缺）' },
      { name: 'local_app_open', status: openPartStatus(verify.local_app_open), observed: describeOpen(verify.local_app_open) },
      { name: 'space_app_open', status: openPartStatus(verify.space_app_open), observed: describeOpen(verify.space_app_open) },
      { name: 'session_cards', status: boolPartStatus(verify.session_cards), observed: verify.session_cards?.observed ?? '（缺）' },
      { name: 'pane_open', status: boolPartStatus(verify.pane_open), observed: verify.pane_open?.observed ?? '（缺）' },
      { name: 'prompts', status: boolPartStatus(verify.prompts), observed: verify.prompts?.observed ?? '（缺）' },
    ]
    const label = (status: PartStatus): string => status === 'passed' ? '过' : status === 'failed' ? '不过' : status === 'not_run' ? '未跑' : '缺证据'
    const timeline = parts.map((p) => `${p.name}=${label(p.status)}（${p.observed}）`).join('；')
    const failed = parts.filter((p) => p.status === 'failed')
    const notRun = parts.filter((p) => p.status === 'not_run' || p.status === undefined)
    const evidence = ['verify/result.json', 'switch/result.json']
    if (failed.length > 0) {
      // 明确的失败优先于未跑/缺证据：一部分不过 → failed（未跑项写进 observed）。
      const notRunNote = notRun.length > 0 ? `——未跑/缺证据：${notRun.map((p) => p.name).join('、')}` : ''
      appname07 = { scenario_id: 'APPNAME-07', status: 'failed', observed: `各子判定：${timeline}——不过项：${failed.map((p) => p.name).join('、')}${notRunNote}`, evidence }
    } else if (notRun.length > 0) {
      // 没有失败项：未跑（旅程限制/数据不足）或缺证据 → not_run，逐项点名，不判 failed。
      appname07 = { scenario_id: 'APPNAME-07', status: 'not_run', observed: `各子判定：${timeline}——未跑/缺证据：${notRun.map((p) => p.name).join('、')}`, evidence }
    } else {
      appname07 = { scenario_id: 'APPNAME-07', status: 'passed', observed: `各子判定：${timeline}`, evidence }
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

// ------------------------------------------------------------------ 纯函数：conclude 的输入投影（四份 result.json → 判定输入）

/** conclude-upgrade 读到的四份 result.json 原始读数（缺文件为 null）。 */
export interface ConcludeRawResults {
  restore: Record<string, unknown> | null
  switch: Record<string, unknown> | null
  verify: Record<string, unknown> | null
  quit: Record<string, unknown> | null
}

const resultString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null

/**
 * 把四份 result.json 的原始读数折成 conclude 的判定输入（纯函数，单测覆盖）。
 * 缺文件 → ran:false + NOT_RUN 错误码；restore 的 ok 兼容 `restored:true` 旧字段。
 */
export function buildConcludeInputs(raw: ConcludeRawResults): UpgradeConcludeInputs {
  const verifyScenarios = ((raw.verify?.scenarios ?? {}) ) as Record<string, Record<string, unknown>>
  const appskill = verifyScenarios.APPSKILL_10 ?? {}
  const appname = verifyScenarios.APPNAME_07 ?? {}
  const restoreOk = raw.restore ? (raw.restore.ok === true || raw.restore.restored === true) : false
  return {
    restore: raw.restore
      ? { ran: true, ok: restoreOk, code: restoreOk ? null : 'RESTORE_FAILED' }
      : { ran: false, code: 'RESTORE_NOT_RUN' },
    switch: raw.switch
      ? {
          ran: true,
          ok: raw.switch.ok === true,
          code: raw.switch.ok === true ? null : String(raw.switch.code ?? 'SWITCH_FAILED'),
          relogin_required: typeof raw.switch.relogin_required === 'boolean' ? raw.switch.relogin_required : undefined,
          landed_on: resultString(raw.switch.landed_on),
          login_ok: typeof raw.switch.login_ok === 'boolean' ? raw.switch.login_ok : null,
        }
      : { ran: false, code: 'SWITCH_NOT_RUN' },
    verify: raw.verify
      ? {
          ran: raw.verify.status === 'ok',
          code: raw.verify.status === 'ok' ? null : String(raw.verify.error_code ?? 'VERIFY_FAILED'),
          doc_override: appskill.doc_override as DocOverrideJudgment | undefined,
          docs_sync: appskill.docs_sync as DocsSyncReading | undefined,
          home_my_apps: appname.home_my_apps as HomeMyAppsJudgment | undefined,
          local_app_open: appname.local_app_open as AppOpenOutcome | undefined,
          space_app_open: appname.space_app_open as AppOpenOutcome | undefined,
          session_cards: appname.session_cards as SessionCardsJudgment | undefined,
          pane_open: appname.pane_open as PaneOpenJudgment | undefined,
          prompts: appname.prompts as PromptJudgment | undefined,
        }
      : { ran: false, code: 'VERIFY_NOT_RUN' },
    quit: raw.quit
      ? { ran: true, ok: raw.quit.ok === true, code: raw.quit.ok === true ? null : 'QUIT_FAILED' }
      : { ran: false, code: 'QUIT_NOT_RUN' },
  }
}

// ------------------------------------------------------------------ IO：路径、守卫、备份还原

export function upgradeInfo(message: string): void {
  console.error(`${LOG_PREFIX} ${message}`)
}

/** 一次运行的标识（各子命令写进自己的 result.json，conclude-upgrade 用它拒绝混批证据）。 */
export function newRunId(): string {
  return randomUUID()
}

// ------------------------------------------------------------------ 升级运行标识：一次升级运行只有一个 run_id（<E>/upgrade/run.json）

/** 持久化的升级运行标识（restore 生成并写 run.json；switch/verify/quit/conclude 沿用）。 */
export interface UpgradeRunRecord {
  run_id: string
  started_at: string
  instance?: number
  instance_root?: string
}

/** 各步证据文件相对证据根的路径（restore 重跑作废旧运行时按这份清单挪文件）。 */
export const UPGRADE_STEP_RESULT_FILES = [
  'restore/result.json',
  'switch/result.json',
  'verify/result.json',
  'quit/result.json',
  'upgrade/result.json',
  'upgrade/conclusions.json',
] as const

/**
 * 旧运行结果的作废改名（纯函数，单测覆盖）：`<step>/result.json` →
 * `<step>/result.prev-<旧run_id>.json`，`upgrade/conclusions.json` →
 * `upgrade/conclusions.prev-<旧run_id>.json`。只映射给出的存在清单；旧 run_id
 * 里不安全字符折成 `-`，空则用 unknown。
 */
export function previousRunArchiveTargets(existingFiles: readonly string[], previousRunId: string): Array<{ from: string; to: string }> {
  const oldId = previousRunId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'unknown'
  const out: Array<{ from: string; to: string }> = []
  for (const from of existingFiles) {
    if (from.endsWith('/result.json')) {
      out.push({ from, to: `${from.slice(0, -'result.json'.length)}result.prev-${oldId}.json` })
    } else if (from.endsWith('/conclusions.json')) {
      out.push({ from, to: `${from.slice(0, -'conclusions.json'.length)}conclusions.prev-${oldId}.json` })
    }
  }
  return out
}

/** 读持久化的运行标识（`<E>/upgrade/run.json`）。缺文件 / 坏 JSON / 缺 run_id → null。 */
export function readUpgradeRunRecord(evidenceDir: string): UpgradeRunRecord | null {
  let raw: string
  try {
    raw = readFileSync(join(evidenceDir, 'upgrade', 'run.json'), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const runId = typeof parsed.run_id === 'string' ? parsed.run_id.trim() : ''
    if (!runId) return null
    return {
      run_id: runId,
      started_at: typeof parsed.started_at === 'string' ? parsed.started_at : '',
      instance: typeof parsed.instance === 'number' ? parsed.instance : undefined,
      instance_root: typeof parsed.instance_root === 'string' ? parsed.instance_root : undefined,
    }
  } catch {
    return null
  }
}

/**
 * switch / verify / quit 沿用 restore 持久化的运行标识。
 * 缺 run.json = 升级运行没开始：`RUN_NOT_STARTED`（退出码 1），调用方必须在触碰实例之前调用。
 */
export function requireUpgradeRunId(evidenceDir: string): string {
  const record = readUpgradeRunRecord(evidenceDir)
  if (!record) {
    throw new LiveAdminError(
      'RUN_NOT_STARTED',
      `证据目录没有这次升级运行的 run.json（${join(evidenceDir, 'upgrade', 'run.json')}）：先跑 restore 生成运行标识，再跑后续步骤`,
      1,
    )
  }
  return record.run_id
}

/**
 * restore 开一次新的升级运行：写 `<E>/upgrade/run.json`（0600），并把旧运行留在各步的
 * result.json / conclusions.json 挪开为 `*.prev-<旧run_id>.json`——旧结果绝不被新运行沿用
 * （run.json 不在时按 unknown 命名）。返回旧 run_id 与实际挪走的文件。
 */
export function startUpgradeRun(
  evidenceDir: string,
  runId: string,
  nowIso: string,
  meta: { instance?: number; instance_root?: string } = {},
): { previous_run_id: string | null; archived: Array<{ from: string; to: string }> } {
  const upgradeDir = join(evidenceDir, 'upgrade')
  ensureDir(upgradeDir)
  const previous = readUpgradeRunRecord(evidenceDir)
  const archived: Array<{ from: string; to: string }> = []
  const existing = UPGRADE_STEP_RESULT_FILES.filter((relative) => existsSync(join(evidenceDir, relative)))
  for (const target of previousRunArchiveTargets(existing, previous?.run_id ?? 'unknown')) {
    try {
      renameSync(join(evidenceDir, target.from), join(evidenceDir, target.to))
      archived.push(target)
    } catch {
      // 挪不动就留着：conclude 的 run_id 对账（含 persisted_run_id）仍会拒绝旧结果。
    }
  }
  writePrivateJson(join(upgradeDir, 'run.json'), {
    run_id: runId,
    started_at: nowIso,
    ...meta,
  })
  return { previous_run_id: previous?.run_id ?? null, archived }
}

/** 真实路径解析：路径还不存在时，往上找第一个存在的祖先，解析后把整段剩余尾段拼回。 */
export function realpathLoose(path: string): string {
  const target = resolve(path)
  try { return resolve(realpathSync(target)) } catch { /* 路径还不存在：往上找锚点 */ }
  let rest = basename(target)
  let dir = resolve(target, '..')
  for (;;) {
    try { return join(resolve(realpathSync(dir)), rest) } catch { /* 祖先也不存在，继续往上 */ }
    const parent = resolve(dir, '..')
    if (parent === dir) return target // 到根也没有存在的祖先：按原样返回
    rest = join(basename(dir), rest)
    dir = parent
  }
}

/**
 * 备份保护（纯逻辑部分单测覆盖）：path 与备份根互不包含也不相等（两边都先解析真实路径，
 * /var ↔ /private/var 这类软链写法算同一处；不存在的路径按最近存在祖先解析）。
 * 应用在每个子命令动任何东西之前，对象是实例目录与证据目录。
 */
export function assertNotProtected(path: string, protectedRoot: string, label = '目录'): void {
  const a = realpathLoose(protectedRoot)
  const c = realpathLoose(path)
  const inside = (child: string, ancestor: string): boolean =>
    child === ancestor || child.startsWith(ancestor.endsWith('/') ? ancestor : `${ancestor}/`)
  if (inside(c, a) || inside(a, c)) {
    throw new LiveAdminError('PROTECTED_PATH', `${label}与备份目录重叠（相同或互相包含），拒绝：${path} ↔ ${protectedRoot}`, 2)
  }
}

/** 所有权探针（可注入，决策表单测覆盖）；缺省用 process.kill(pid,0) 与 ps。 */
export interface OwnershipProbes {
  alive?: (pid: number) => boolean
  commandLine?: (pid: number) => string
}

const defaultAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch { return false }
}

/**
 * 所有权核对（login.ts 同款事实，decision 表单测覆盖）：会话里的 pid 必须活着，
 * 且命令行带本实例的标记路径。不满足就不是（或不还是）本旅程拉起的实例，
 * 连调试端口之前必须拒绝——否则 quit/verify 会动到别人的客户端。
 */
export function assertSessionOwnership(session: { pid: number; marker: string }, probes: OwnershipProbes = {}): void {
  const alive = probes.alive ?? defaultAlive
  const lineOf = probes.commandLine ?? commandLineOf
  if (!alive(session.pid)) {
    throw new LiveAdminError('SESSION_NOT_RUNNING', `会话里的客户端进程不在了（pid ${session.pid}），拒绝连调试端口`, 1)
  }
  const command = lineOf(session.pid)
  if (!command.includes(session.marker)) {
    throw new LiveAdminError('SESSION_NOT_OURS', `进程 ${session.pid} 的命令行不带本实例标记（${session.marker}），不是本旅程的实例，拒绝操作`, 1)
  }
}

/**
 * 读并校验 session.json（装新包装 / 拉起之前就要做，坏文件不能等到 spawn 之后才发现）：
 * 必须是合法 JSON、marker 严格等于本实例的包装入口路径、pid / debug_port / cdp_ws_url 齐全。
 */
export function readValidatedSessionFile(instanceDir: string): SessionInfo {
  const sessionFile = join(instanceDir, 'session.json')
  let parsed: SessionInfo
  try {
    parsed = JSON.parse(readFileSync(sessionFile, 'utf8')) as SessionInfo
  } catch (error) {
    throw new LiveAdminError('SESSION_CORRUPT', `session.json 不是合法 JSON：${sessionFile}（${error instanceof Error ? error.message : String(error)}）`, 1)
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.marker || parsed.marker !== upgradeMarker(instanceDir)) {
    throw new LiveAdminError('SESSION_CORRUPT', `会话文件损坏：marker 不是本实例的包装入口路径：${sessionFile}`, 1)
  }
  if (typeof parsed.pid !== 'number' || typeof parsed.debug_port !== 'number' || !parsed.cdp_ws_url) {
    throw new LiveAdminError('SESSION_CORRUPT', `会话文件缺 pid / debug_port / cdp_ws_url：${sessionFile}`, 1)
  }
  return parsed
}

/** 实例目录推导：直接复用 launch.ts 导出的 resolveInstanceDir（--instance-root 指定时同一条 <root>/instance-<N>）。 */
export function upgradeInstanceDir(instance: number, instanceRoot: string): string {
  return resolveInstanceDir('(unused-root)', instance, instanceRoot)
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
export function assertNoLiveClient(instanceDir: string, instanceRoot?: string): { pid: number; command: string }[] {
  const marker = upgradeMarker(instanceDir)
  const rows = processesWithMarker(marker).filter((row) => !row.command.includes('/Applications/ZCode.app'))
  if (rows.length > 0) {
    throw new LiveAdminError(
      'INSTANCE_RUNNING',
      `工作副本上还有活着的客户端形态进程（${rows.map((row) => `pid ${row.pid}`).join('、')}）；本框架不杀进程，请先走 quit 子命令`,
      1,
      `bun apps-refactor-upgrade.ts quit --instance-root ${instanceRoot ?? '(实例根目录)'}`,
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
 * 还原后与备份核对：文件数与 genui.md 指纹必须一致，不一致按失败处理
 * （半截还原不能当成功的基线）。返回还原后的文件数与旧版文档指纹。
 */
export function restoreWorkingCopy(backupDir: string, workingDir: string): RestoreResult {
  const backup = resolve(backupDir)
  const working = resolve(workingDir)
  if (!existsSync(backup) || !statSync(backup).isDirectory()) {
    throw new LiveAdminError('BACKUP_MISSING', `备份目录不存在或不是目录：${backup}`, 1)
  }
  // 真实路径比对（软链也算）：任何一边落在另一边里面或相等，删除式还原都不能做。
  assertNotProtected(working, backup, '工作副本实例目录')
  assertNoLiveClient(working)
  rmSync(working, { recursive: true, force: true })
  const copy = spawnSync('cp', ['-a', backup, working], { encoding: 'utf8', timeout: 120_000 })
  if (copy.status !== 0) {
    throw new LiveAdminError('RESTORE_FAILED', `cp -a 失败：${redactSecrets((copy.stderr ?? '').trim()).slice(0, 200)}`, 1)
  }
  const backupFingerprint = fingerprintFile(join(backup, 'config', 'docs', 'genui.md'))
  const baselineFingerprint = fingerprintFile(join(working, 'config', 'docs', 'genui.md'))
  const backupFiles = countFilesRecursively(backup)
  const workingFiles = countFilesRecursively(working)
  const fingerprintsMatch = baselineFingerprint.sha256 === backupFingerprint.sha256
  if (workingFiles !== backupFiles || !fingerprintsMatch) {
    throw new LiveAdminError(
      'RESTORE_MISMATCH',
      `还原后与备份不一致：文件数 ${workingFiles}（备份 ${backupFiles}），genui.md 指纹一致=${fingerprintsMatch ? '是' : '否'}；请重跑 restore`,
      1,
    )
  }
  return {
    working_dir: working,
    backup_dir: backup,
    restored: true,
    working_files: workingFiles,
    backup_files: backupFiles,
    baseline_fingerprint: baselineFingerprint,
    backup_fingerprint: backupFingerprint,
    fingerprints_match: fingerprintsMatch,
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
    // POO-596 D1：实例台账（run/instance.json），R6 指定写在本 try 内——写失败即失败
    // （LEDGER_WRITE_FAILED 走下面 catch 的清理：收拾自己拉起的 pid），不静默。
    // repo_root 记 newBuildRoot：实际起它的树（升级场景实例目录属原树、二进制取自新树）。
    writeInstanceLedger(buildInstanceLedger({
      startedBy: 'apps-refactor-upgrade.spawn-upgraded',
      instanceDir,
      marker: wrapperPath,
      pid: spawnedPid,
      debugPort: port,
      repoRoot: newBuildRoot,
      instance,
    }))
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
    // 清理自己拉起的进程（只按记下的 pid），并等它真正消失再返回——
    // 半死的客户端不能留给下一步（quit/restore 都会拒绝在活进程上动手）。
    try { process.kill(spawnedPid, 'SIGTERM') } catch { /* 已退出 */ }
    const termDeadline = Date.now() + 10_000
    while (Date.now() < termDeadline && defaultAlive(spawnedPid)) await sleep(300)
    if (defaultAlive(spawnedPid)) {
      try { process.kill(spawnedPid, 'SIGKILL') } catch { /* 已退出 */ }
      const killDeadline = Date.now() + 5_000
      while (Date.now() < killDeadline && defaultAlive(spawnedPid)) await sleep(200)
    }
    throw error
  }
}

/**
 * 从这次拉起之后的日志偏移里取 DevTools 端口。
 * launch.ts 导出了同一条实现的 extractDevToolsPort，这里直接复用（保留旧导出名兼容）。
 */
export function extractDevToolsPortFromLog(log: Buffer, startOffset: number): number | null {
  return extractDevToolsPort(log, startOffset)
}

/** 客户端标准错误末若干行（已脱敏；读不到返回 undefined）。launch.ts 导出的 stderrTail 的别名。 */
export const stderrTailOf = stderrTail

/**
 * 更新 session.json（0600）：pid / debug_port / cdp_ws_url 恒更新；
 * main_bundle_sha256 / head / repo_root 可选——switch 成功后把这三项也换成新构建的值，
 * 让会话文件如实记录「现在跑的是哪个构建」（verify 的构建 sha 门槛读的就是它）。
 */
export function updateSessionPointer(
  instanceDir: string,
  patch: { pid: number; debug_port: number; cdp_ws_url: string; main_bundle_sha256?: string; head?: string; repo_root?: string },
): SessionInfo {
  const sessionFile = join(instanceDir, 'session.json')
  const previous = readValidatedSessionFile(instanceDir)
  const next: SessionInfo = { ...previous, pid: patch.pid, debug_port: patch.debug_port, cdp_ws_url: patch.cdp_ws_url }
  if (patch.main_bundle_sha256 !== undefined) next.main_bundle_sha256 = patch.main_bundle_sha256
  if (patch.head !== undefined) next.head = patch.head
  if (patch.repo_root !== undefined) next.repo_root = patch.repo_root
  writeFileSync(sessionFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return next
}

/** 新构建工作树的 HEAD 提交（git rev-parse HEAD；读不到为空串）。 */
export function gitHeadOf(repoRoot: string): string {
  const result = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
  return (result.stdout ?? '').trim()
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
      home_title: Boolean(document.querySelector(${JSON.stringify(UPGRADE_SELECTORS.homeHub)})),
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
 * 回首页（升级阶段的健壮版）：顶栏常驻（POO-393 U1 起项目页签也有标签条），
 * 回首页走标签条自带的 Home 页签（topbar-home-tab）。已在首页（目录标题 +
 * 我的应用分区都在）直接返回。
 */
export async function openHomeRobust(main: CdpSession, timeoutMs = 45_000): Promise<{ via: 'already' | 'topbar' }> {
  const homeReadyExpr = `Boolean(document.querySelector('[data-testid="home-directory-title"]')) && Boolean(document.querySelector('[data-testid="home-my-apps"]'))`
  const tryClick = async (selector: string): Promise<void> => {
    const rect = await evaluate<{ x: number; y: number; covered: boolean } | null>(main, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return null; const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el))); if (covered) return null; return { x: r.x + r.width / 2, y: r.y + r.height / 2, covered: false } })()`).catch(() => null)
    if (rect) await clickAt(main, rect.x, rect.y)
  }
  if (await evaluate<boolean>(main, homeReadyExpr).catch(() => false)) return { via: 'already' }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await tryClick('[data-testid="topbar-home-tab"]')
    await sleep(1200)
    if (await evaluate<boolean>(main, homeReadyExpr).catch(() => false)) return { via: 'topbar' }
  }
  throw new CdpError(`回首页超时（${timeoutMs}ms；顶栏首页页签不可点）`)
}

/** 首页「我的应用」分区的明细读数（本机项 testid、空间徽标、卡片标题、计数徽标、空间行打开按钮）。 */
export async function readHomeMyAppsDetail(main: CdpSession): Promise<HomeMyAppsReading> {
  return evaluate<HomeMyAppsReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const section = document.querySelector('[data-testid="home-my-apps"]')
    const countBadge = document.querySelector('[data-testid="home-my-apps-count"]')
    const localEntries = Array.from(document.querySelectorAll('[data-testid^="home-myapp-local-"]'))
    const openButtons = Array.from(document.querySelectorAll('[data-testid^="home-myapp-local-open-"]'))
    const spaceOpenButtons = Array.from(document.querySelectorAll('[data-testid^="home-myapp-open-"]'))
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
      space_open_testids: spaceOpenButtons.map((el) => el.getAttribute('data-testid') || ''),
      cards,
      saved_badge_testids: savedBadges.map((el) => el.getAttribute('data-testid') || ''),
      section_text: section ? text(section).slice(0, 800) : '',
    }
  })()`)
}

/**
 * 提示快照：迁移提示、alert/alertdialog、toast（带 data-type 明细）、「画布」
 * （按界面文字/历史会话原文/隐藏页签分类）。关键词扫描按 ui/thread/hidden 分档计数，
 * 各档有各自的名额——会话原文命满不再占走界面名额（此前先扫到的历史文本会提前吃满
 * 总名额，把真正在界面上的「画布」漏掉）；另外还扫 aria-label / title / placeholder
 * 属性里的「画布」（按钮的可及名经常只写在属性上）。
 */
export async function readPromptSnapshot(main: CdpSession, stage: string): Promise<PromptReading> {
  return evaluate<PromptReading>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const visible = (el) => typeof el.checkVisibility === 'function' ? el.checkVisibility() : Boolean(el.offsetParent || el.getClientRects().length)
    const classifyWord = (word, limit) => {
      const out = []
      const counts = { ui: 0, thread: 0, hidden: 0 }
      const room = (where) => counts[where] < limit && out.length < limit * 3
      const take = (where, value, index) => {
        if (!room(where)) return
        counts[where] += 1
        out.push({ where, context: value.slice(Math.max(0, index - 20), index + word.length + 22).replace(/\\s+/g, ' ') })
      }
      if (document.body) {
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
              where = !visible(el) ? 'hidden' : el.closest('[class*="group/msg"], [data-ca-block-type], .markdown-content') ? 'thread' : 'ui'
            }
            take(where, value, index)
            index = value.indexOf(word, index + word.length)
          }
        }
      }
      // 属性扫描：aria-label / title / placeholder（可见的算 ui，隐藏的算 hidden）。
      for (const el of document.querySelectorAll('[aria-label], [title], [placeholder]')) {
        for (const attr of ['aria-label', 'title', 'placeholder']) {
          const value = el.getAttribute(attr) || ''
          let index = value.indexOf(word)
          while (index >= 0) {
            take(visible(el) ? 'ui' : 'hidden', attr + '=' + value, index)
            index = value.indexOf(word, index + word.length)
          }
        }
      }
      return out
    }
    const toasts = Array.from(document.querySelectorAll('[data-sonner-toast]'))
      .map((el) => ({ type: el.getAttribute('data-type'), text: text(el).slice(0, 120) }))
      .filter((t) => t.text.length > 0).slice(0, 5)
    return {
      stage: ${JSON.stringify(stage)},
      migration_matches: classifyWord('迁移', 5),
      alert_texts: Array.from(document.querySelectorAll('[role="alert"], [role="alertdialog"]')).map((el) => text(el).slice(0, 120)).filter((t) => t.length > 0).slice(0, 5),
      toast_texts: toasts.map((t) => t.text),
      toast_details: toasts,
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
 * 与调用方共享的 CDP 客户端断开一个已附着目标：只 Target.detachFromTarget，
 * 绝不 cdp.close()——那会把调用方自己的浏览器级连接一起关掉，
 * 后面同连接上的读数（提示快照等）会全部失败。
 */
export async function detachTarget(session: CdpSession): Promise<void> {
  try {
    await session.cdp.send('Target.detachFromTarget', { sessionId: session.sessionId })
  } catch { /* 会话已经断开 */ }
}

/** Target.getTargets 的只读投影（「打开」步的基线/对照清单）。 */
export async function listTargetFacts(cdp: CdpClient): Promise<AppOpenTargetFact[]> {
  const targets = await listTargets(cdp)
  return targets.map((t) => ({ type: t.type, target_id: t.targetId, url: t.url }))
}

/** 附着到 guest 目标读一次健康事实（readyState / 协议 / 正文字数 / 标题）。 */
export async function readGuestHealth(session: CdpSession, appId: string | null): Promise<GuestHealthFact> {
  return evaluate<GuestHealthFact>(session, `(() => ({
    app_id: ${JSON.stringify(appId)},
    ready_state: document.readyState,
    protocol: location.protocol,
    body_chars: document.body ? (document.body.innerText || '').length : 0,
    title: (document.title || '').slice(0, 120),
    body_head: document.body ? (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200) : '',
  }))()`)
}

/** toast 清单（data-type + 文字），「打开」步的错误 toast 判定用。 */
export async function readToastFacts(main: CdpSession): Promise<AppOpenToastFact[]> {
  return evaluate<AppOpenToastFact[]>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    return Array.from(document.querySelectorAll('[data-sonner-toast]'))
      .map((el) => ({ type: el.getAttribute('data-type'), text: text(el).slice(0, 120) }))
      .filter((t) => t.text.length > 0).slice(0, 5)
  })()`)
}

/** 页签条里一个普通页签的原始读数（属性原样采集，身份匹配在纯函数里做）。 */
export interface RawTopbarTab {
  tab_id: string
  tab_type: string | null
  /** 页签所属应用 id（data-app-id；构建不带该属性时为 null）。 */
  app_id: string | null
  /** 页签文字（空白折叠后）；空间路径拿它与应用名做全等比对。 */
  text: string
  active: boolean
}

/** 「打开」点击后的页面原始读数（页签条原样清单 + 右栏/载体/webview 事实）。 */
export interface RawAppOpenDomFacts {
  strip_readable: boolean
  tabs: RawTopbarTab[]
  active_tab_title_hit: boolean
  native_surface: boolean
  visible_webview_hit: boolean
}

/**
 * 顶层应用页签身份匹配（纯函数，单测覆盖；读者与判定共用这一条规则）：
 * - gen-ui-app：data-app-id 精确等于 `gen-ui-app-<appId>`（不看标题文字；页签自身
 *   的 data-tab-id 是打开时随机的 webapp-<uuid>，不能当应用身份）；
 * - product-space-app：data-tab-id 以 `product-space-app-` 开头 + data-tab-type="webapp"
 *   + 页签文字 == 期望应用名（id 每次随机 `product-space-app-<uuid>`，不能当身份）。
 * 对上多条（空间路径同名页签）→ identity_ambiguous，判定记 not_run 不点击确认归属。
 */
export function matchTopbarTabs(
  raw: { strip_readable: boolean; tabs: RawTopbarTab[] },
  identity: AppOpenTabIdentity,
  appTitle: string,
): AppOpenTopTabFact {
  // 标题比对：两侧空白折叠后的全等（读者采集时已折叠一次，这里再折叠保证纯函数独立成立）。
  const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim()
  const wanted = collapse(appTitle)
  // 发版构建实跑事实（2026-12-13）：应用页签的 data-tab-id 是打开时随机生成的
  // （openAppTabAtom → webapp-<uuid>；ProductSpaceAppLaunchBridge → product-space-app-<uuid>），
  // 应用 id（gen-ui-app-<appId>）只在页签的 data-app-id 属性上。
  const matched = raw.tabs.filter((tab) => identity.kind === 'gen-ui-app'
    ? tab.app_id === `gen-ui-app-${identity.appId}`
    : tab.tab_id.startsWith('product-space-app-') && tab.tab_type === 'webapp' && collapse(tab.text) === wanted)
  return {
    strip_readable: raw.strip_readable,
    app_ids_readable: raw.tabs.some((tab) => tab.app_id),
    matched_tab_ids: matched.map((tab) => tab.tab_id),
    active_matched_count: matched.filter((tab) => tab.active).length,
    identity_ambiguous: matched.length > 1,
  }
}

/**
 * 「打开」点击后的 DOM 事实：页签条原样清单 + 右栏 browser-area-tab 标题命中 +
 * native-canvas-surface + 可见 webview（src 命中应用 index.html，仅 gen-ui 路径用）。
 * 顶层应用页签的身份匹配在 matchTopbarTabs（纯函数）里做。
 */
export async function readAppOpenDomFacts(main: CdpSession, identity: AppOpenTabIdentity, appTitle: string): Promise<AppOpenDomFact> {
  const raw = await evaluate<RawAppOpenDomFacts>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const visible = (el) => typeof el.checkVisibility === 'function' ? el.checkVisibility() : Boolean(el.offsetParent || el.getClientRects().length)
    const needle = ${JSON.stringify(identity.kind === 'gen-ui-app' ? `/genui-apps/${identity.appId}/index.html` : '')}
    const wanted = ${JSON.stringify(appTitle)}
    const tabs = Array.from(document.querySelectorAll('[data-testid="topbar-tab"]')).map((tab) => ({
      tab_id: tab.getAttribute('data-tab-id') || '',
      tab_type: tab.getAttribute('data-tab-type'),
      app_id: tab.getAttribute('data-app-id'),
      text: text(tab),
      active: tab.getAttribute('data-active') === 'true',
    }))
    let tabHit = false
    for (const tab of document.querySelectorAll('[role="tab"][data-testid^="browser-area-tab-"]')) {
      if (tab.getAttribute('aria-selected') !== 'true') continue
      if (text(tab).includes(wanted)) { tabHit = true; break }
    }
    const native_surface = Boolean(document.querySelector('[data-testid="native-canvas-surface"]'))
    let webviewHit = false
    for (const w of document.querySelectorAll('webview')) {
      if ((w.getAttribute('src') || '').includes(needle) && visible(w)) { webviewHit = true; break }
    }
    return {
      strip_readable: tabs.length > 0,
      tabs,
      active_tab_title_hit: tabHit,
      native_surface,
      visible_webview_hit: webviewHit,
    }
  })()`)
  return {
    top_tab: matchTopbarTabs({ strip_readable: raw.strip_readable, tabs: raw.tabs }, identity, appTitle),
    active_tab_title_hit: raw.active_tab_title_hit,
    native_surface: raw.native_surface,
    visible_webview_hit: raw.visible_webview_hit,
  }
}

/**
 * 安装确认框兜底（只读源码结论：useMemberAppActions.installAndLaunch 走 POO-237 的
 * **无确认安装**——resolveLaunch → installProductSpaceBundle → 成功 toast → 重 resolve →
 * launchHandoff.publish，正常流程不弹框；取消静默、失败只 toast）。这里保守兜底：
 * 页面出现可见确认框（confirm-dialog / role=dialog）时，仅当框内文字包含应用名才点
 * `[data-testid="confirm-dialog-action"]`；否则一个都不点，原样记录框内文字片段。
 * 返回的事实原样进 result.json（writePrivateJson 过 redactSecrets）。
 */
export interface InstallDialogFact {
  dialog_seen: boolean
  clicked: boolean
  note: string | null
}

export async function handleInstallConfirmDialog(main: CdpSession, appTitle: string): Promise<InstallDialogFact> {
  const dialogSelector = UPGRADE_SELECTORS.confirmDialog
  const actionSelector = UPGRADE_SELECTORS.confirmDialogAction
  return evaluate<InstallDialogFact>(main, `(() => {
    const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
    const visible = (el) => typeof el.checkVisibility === 'function' ? el.checkVisibility() : Boolean(el.offsetParent || el.getClientRects().length)
    const dialog = Array.from(document.querySelectorAll(${JSON.stringify(dialogSelector)}))
      .find((el) => visible(el))
    if (!dialog) return { dialog_seen: false, clicked: false, note: null }
    const dialogText = text(dialog)
    const wanted = ${JSON.stringify(appTitle)}
    if (!dialogText.includes(wanted)) {
      return { dialog_seen: true, clicked: false, note: '确认框出现但文字不含应用名「' + wanted + '」，不点击（框内文字：' + dialogText.slice(0, 120) + '）' }
    }
    const action = dialog.querySelector(${JSON.stringify(actionSelector)})
    if (!action) {
      return { dialog_seen: true, clicked: false, note: '确认框文字含应用名「' + wanted + '」但没找到确认按钮（confirm-dialog-action），不点击' }
    }
    action.click()
    return { dialog_seen: true, clicked: true, note: '确认框文字含应用名「' + wanted + '」，已点确认（confirm-dialog-action）' }
  })()`)
}

/** 页面里 webview / 占位条的全量原始读数（scoped 过滤之前，含每张卡片容器文字）。 */
export interface RawInlineFacts {
  webviews: RawWebviewFact[]
  placeholders: RawPlaceholderFact[]
  text: string
}

/**
 * 读「本会话且可见」的内嵌卡片事实（等读数稳定：连续两次一致才算采完，
 * 不再固定睡 2.5 秒）。此前用全量 webview 清单：早先步骤打开的应用页签一直挂在
 * DOM 里（隐藏），把「内嵌」变成空洞的真；这里先采全量，再按
 * poloSession=<sessionId> + checkVisibility() 过滤（scopeInlineCards，纯函数）。
 */
export async function readScopedInlineCards(main: CdpSession, sessionId: string, timeoutMs = 8000): Promise<InlineCardsReading> {
  const read = async (): Promise<InlineCardsReading> => {
    const raw = await evaluate<RawInlineFacts>(main, `(() => {
      const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim()
      const visible = (el) => typeof el.checkVisibility === 'function' ? el.checkVisibility() : Boolean(el.offsetParent || el.getClientRects().length)
      const cardText = (w) => {
        // 卡片容器：从 webview 往上走，容器一旦包含别的应用的卡片就停；取有按钮的最小容器文字。
        let el = w.parentElement
        for (let i = 0; i < 8 && el; i++) {
          const ids = new Set()
          for (const inner of el.querySelectorAll('webview')) {
            const m = (inner.getAttribute('src') || '').match(/\\/genui-apps\\/([^/?#]+)\\/index\\.html/)
            if (m) ids.add(m[1])
          }
          if (ids.size > 1) break
          if (el.querySelectorAll('button').length > 0) return text(el).slice(0, 500)
          el = el.parentElement
        }
        return ''
      }
      const webviews = Array.from(document.querySelectorAll('webview')).map((w) => {
        const src = w.getAttribute('src') || ''
        const appMatch = src.match(/\\/genui-apps\\/([^/?#]+)\\/index\\.html/)
        const sessionMatch = src.match(/[?&]poloSession=([^&#]+)/)
        return {
          app_id: appMatch ? appMatch[1] : null,
          src_tail: src.slice(-110),
          session_id: sessionMatch ? decodeURIComponent(sessionMatch[1]) : null,
          visible: visible(w),
          card_text: cardText(w),
        }
      })
      const placeholders = Array.from(document.querySelectorAll('[data-genui-canvas-placeholder]')).map((el) => ({
        app_id: String(el.getAttribute('data-genui-canvas-placeholder') || ''),
        visible: visible(el),
      }))
      const mainPane = document.querySelector('[data-radix-scroll-area-viewport]') || document.body
      return { webviews, placeholders, text: text(mainPane).slice(0, 3000) }
    })()`)
    return scopeInlineCards(raw, sessionId)
  }
  return waitForStableRead(read, timeoutMs, 600)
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
