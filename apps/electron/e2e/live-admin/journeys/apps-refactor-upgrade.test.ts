// apps-refactor-upgrade 旅程的纯函数/决策表单测（不起客户端、不出网、不连任何实例）。
// 覆盖：文档指纹与 "canvas app" 计数、覆盖判定、文档同步比对、首页「我的应用」判定
// （saved_present 按保存行算、打开目标 selectSpaceRow 身份/标题唯一对应 + 唯一行兜底 +
// SPACE_ROW_AMBIGUOUS 不点击）、「打开」判定（共用规则：顶层页签 topbar-tab 路径 (a) /
// 右栏路径 (b) / 读不到页签条 not_run、guest 标题语义新目标、错误 toast）、guest 健康判定、
// 右栏页签与画布目标判定、提示快照判定（空读数不判过）、run_id / sha 混批拒绝（含
// run.json 持久化 id 对账）、升级运行标识（restore 生成 / 其余步沿用 / 重跑作废）与
// restore→switch→verify→quit→conclude 链路（临时证据目录、不连实例）、conclude-upgrade
// 判定（子判定 not_run 不判 failed、每子判定状态入 observed、重登事实单列）、备份保护
// （真实路径）、所有权核对（注入探针的决策表）、session.json 校验、稳定轮询、包装配置
// 与安装（0600）、DevTools 端口提取、实例目录推导与 launch.ts 同源。
// 运行：bun test apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.test.ts
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveInstanceDir } from '../launch.ts'
import {
  UPGRADE_DEFAULTS,
  assertNotProtected,
  assertSessionOwnership,
  buildConcludeInputs,
  buildConclusionsOutput,
  buildWrapperConfig,
  compareDocsDirs,
  countOccurrences,
  docsFingerprint,
  extractDevToolsPortFromLog,
  installWrapper,
  judgeAppOpen,
  judgeDocOverride,
  judgeGuestHealth,
  judgeHomeMyApps,
  judgePaneOpen,
  judgePromptReadings,
  judgeRunIdentity,
  judgeSessionCards,
  judgeUpgradeConclusions,
  localCardTestids,
  matchTopbarTabs,
  pickAppOpenGuestFact,
  previousRunArchiveTargets,
  readUpgradeRunRecord,
  readValidatedSessionFile,
  requireUpgradeRunId,
  savedCards,
  scopeInlineCards,
  sha256Text,
  startUpgradeRun,
  upgradeInstanceDir,
  upgradeMarker,
  waitForStableRead,
  type AppOpenDomFact,
  type AppOpenOutcome,
  type AppOpenTargetFact,
  type AppOpenTopTabFact,
  type RawTopbarTab,
  type DocsFingerprint,
  type HomeMyAppsJudgment,
  type HomeMyAppsReading,
  type PromptReading,
  type RawPlaceholderFact,
  type RawWebviewFact,
  type UpgradeConcludeInputs,
  type UpgradeVerifyOutcome,
} from './apps-refactor-upgrade-lib.ts'

const APPS = { local: UPGRADE_DEFAULTS.appIdLocal, space: UPGRADE_DEFAULTS.appIdSpace, localTitle: UPGRADE_DEFAULTS.appLocalTitle, spaceTitle: UPGRADE_DEFAULTS.appSpaceTitle }
const SESSION_ID = UPGRADE_DEFAULTS.sessionId

// ------------------------------------------------------------------ 指纹与计数

describe('文档指纹与出现计数（APPSKILL-10 的读数面）', () => {
  test('countOccurrences：不重叠计数，空子串为 0', () => {
    expect(countOccurrences('canvas app and canvas app, canvas app!', 'canvas app')).toBe(3)
    expect(countOccurrences('aaaa', 'aa')).toBe(2)
    expect(countOccurrences('任何文本', '')).toBe(0)
    expect(countOccurrences('', 'x')).toBe(0)
  })

  test('docsFingerprint：sha256 / 字节数（UTF-8）/ canvas app 次数', () => {
    const fp = docsFingerprint('# title\nsome canvas app text\n')
    expect(fp.sha256).toBe('3c19df96a9559fd36d9b07a940e726759c19857ec76b3a3b004854360753514c')
    expect(fp.bytes).toBe(Buffer.byteLength('# title\nsome canvas app text\n', 'utf8'))
    expect(fp.canvas_app_occurrences).toBe(1)
    // 多字节字符按 UTF-8 计字节数，不是字符数。
    expect(docsFingerprint('画布').bytes).toBe(6)
  })

  test('sha256Text：已知向量（空串 / hello）', () => {
    expect(sha256Text('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Text('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  })

  test('judgeDocOverride：三条都要成立才算过（含「新旧完全相同」的退化情形）', () => {
    const oldFp: DocsFingerprint = { sha256: 'old', bytes: 26322, canvas_app_occurrences: 4 }
    const newFp: DocsFingerprint = { sha256: 'new', bytes: 26124, canvas_app_occurrences: 0 }
    expect(judgeDocOverride(newFp, newFp, oldFp).passed).toBe(true)
    // 还是旧版（没被覆盖）。
    const unchanged = judgeDocOverride(oldFp, newFp, oldFp)
    expect(unchanged.passed).toBe(false)
    expect(unchanged.differs_from_old).toBe(false)
    // 退化情形：当前 = 新构建 = 旧基线（三个指纹全同）。少了 differs_from_old 这一条
    // 会在这里假过——「内容没变」绝不能算「覆盖成功」。
    const sameFp: DocsFingerprint = { sha256: 'same', bytes: 10, canvas_app_occurrences: 0 }
    const allSame = judgeDocOverride(sameFp, sameFp, sameFp)
    expect(allSame.passed).toBe(false)
    expect(allSame.differs_from_old).toBe(false)
    expect(allSame.matches_new_build).toBe(true)
    // 覆盖了但内容既不是旧版也不是新版（被改坏）。
    const drifted = judgeDocOverride({ sha256: 'drift', bytes: 10, canvas_app_occurrences: 0 }, newFp, oldFp)
    expect(drifted.passed).toBe(false)
    expect(drifted.matches_new_build).toBe(false)
    // 新版文档却还带 "canvas app"（版本错乱）。
    const withCanvas = judgeDocOverride({ sha256: 'weird', bytes: 10, canvas_app_occurrences: 2 }, newFp, oldFp)
    expect(withCanvas.passed).toBe(false)
    expect(withCanvas.canvas_app_gone).toBe(false)
  })

  test('compareDocsDirs：同名同 sha 计一致数，不同与多余的分列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'upgrade-lib-test-'))
    try {
      const userDir = join(dir, 'config-docs')
      const buildDir = join(dir, 'build-docs')
      mkdirSync(userDir, { recursive: true })
      mkdirSync(buildDir, { recursive: true })
      writeFileSync(join(userDir, 'genui.md'), '新版内容')
      writeFileSync(join(buildDir, 'genui.md'), '新版内容')
      writeFileSync(join(userDir, 'other.md'), '用户侧改过')
      writeFileSync(join(buildDir, 'other.md'), '构建侧原样')
      writeFileSync(join(userDir, 'user-only.md'), '只有用户有')
      const reading = compareDocsDirs(userDir, buildDir)
      expect(reading.user_docs_total).toBe(3)
      expect(reading.matched_new_build).toBe(1)
      expect(reading.mismatched).toEqual(['other.md'])
      expect(reading.user_only).toEqual(['user-only.md'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ------------------------------------------------------------------ 首页「我的应用」判定

describe('首页「我的应用」判定（judgeHomeMyApps + selectSpaceRow）', () => {
  // 形状照候选构建实测（HomePage.tsx）与 2026-12-12 真实读数：本机项 testid 内嵌
  // gen-ui-app-<appId>；空间保存行是 home-myapp-card，data-identity-key、saved 徽标尾段、
  // 打开按钮尾段都在 member-app id（UUID）上；行文字含应用名但混着徽标/按钮串，且
  // 同名行可能不止一张——所以 saved_present 只要有保存行就算，打开目标走 selectSpaceRow。
  const goodReading: HomeMyAppsReading = {
    section_present: true,
    count_badge: '2',
    local_entry_testids: [`home-myapp-local-gen-ui-app-${APPS.local}`, `home-myapp-local-remove-gen-ui-app-${APPS.local}`],
    local_open_testids: [`home-myapp-local-open-gen-ui-app-${APPS.local}`],
    space_open_testids: ['home-myapp-open-uuid-a'],
    cards: [
      { identity: 'uuid-a', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false },
    ],
    saved_badge_testids: ['home-myapp-badge-saved-uuid-a'],
    section_text: `仅本机 ${APPS.localTitle} 移除 打开  已保存到空间 未发布 ${APPS.spaceTitle} 打开`,
  }

  test('本机项在、打开按钮在、保存行按标题唯一对应选中、打开按钮在、计数一致 → passed', () => {
    const judgment = judgeHomeMyApps(goodReading, APPS)
    expect(judgment.passed).toBe(true)
    expect(judgment.local_present).toBe(true)
    expect(judgment.local_open_present).toBe(true)
    expect(judgment.saved_present).toBe(true)
    expect(judgment.space_row.status).toBe('selected')
    expect(judgment.space_row.identity).toBe('uuid-a')
    expect(judgment.space_row.open_testid).toBe('home-myapp-open-uuid-a')
    expect(judgment.space_open_present).toBe(true)
    expect(judgment.identity_unique).toBe(true)
    expect(judgment.local_title_seen).toBe(true)
    expect(judgment.count_matches).toBe(true)
  })

  test('saved_present：有 saved 徽标就算；行缺 data-identity-key 也认（按徽标尾段对号）', () => {
    const noAttr = judgeHomeMyApps({
      ...goodReading,
      cards: [{ identity: '', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false }],
    }, APPS)
    expect(noAttr.saved_present).toBe(true)
    expect(noAttr.space_row.status).toBe('selected')
    expect(noAttr.space_row.identity).toBe('uuid-a')
    expect(noAttr.passed).toBe(true)
  })

  test('本机项 testid 不含 appId / 打开按钮缺 / 选中行缺「打开」按钮 / 计数不符 / 分区不在 → 都不过', () => {
    const noLocal = judgeHomeMyApps({ ...goodReading, local_entry_testids: [], local_open_testids: [] }, APPS)
    expect(noLocal.passed).toBe(false)
    expect(noLocal.local_present).toBe(false)
    const noOpen = judgeHomeMyApps({ ...goodReading, local_open_testids: [] }, APPS)
    expect(noOpen.passed).toBe(false)
    expect(noOpen.local_open_present).toBe(false)
    const wrongCount = judgeHomeMyApps({ ...goodReading, count_badge: '5' }, APPS)
    expect(wrongCount.passed).toBe(false)
    expect(wrongCount.count_matches).toBe(false)
    const noSection = judgeHomeMyApps({ ...goodReading, section_present: false }, APPS)
    expect(noSection.passed).toBe(false)
  })

  test('U3 真实形状：三行无 identity（缺 data-identity-key）+ 会话空间应用标题唯一命中 → 通过并点对行', () => {
    // 照 2026-12-12 真实读数（去路径）：三张空间保存行，标题混着徽标/按钮串。
    const rows = [
      { identity: '', title: '加已保存到空间未发布加法计算器暂无描述。发布到本空间删除打开', badge: 'home-myapp-badge-saved-f01c93cb-8110-4958-939c-9f9e66551f86' },
      { identity: '', title: 'B已保存到空间未发布BMI 计算器暂无描述。发布到本空间删除打开', badge: 'home-myapp-badge-saved-dd46d6a9-dd21-413e-a0ca-53de8f5eae59' },
      { identity: '', title: 'B已保存到空间未发布BMI 计算器暂无描述。发布到本空间删除打开', badge: 'home-myapp-badge-saved-62659c18-9cb5-45e8-aaf2-ad35fa70c0db' },
    ]
    const reading: HomeMyAppsReading = {
      ...goodReading,
      count_badge: '4',
      space_open_testids: rows.map((row) => `home-myapp-open-${row.badge.replace('home-myapp-badge-saved-', '')}`),
      cards: rows.map((row) => ({ identity: row.identity, title: row.title, badge_testids: [row.badge], has_local_marker: false })),
      saved_badge_testids: rows.map((row) => row.badge),
    }
    // 会话空间应用（app-mxkncdpd-7eba551b）标题改成「加法计算器」——恰好一行命中 → 选中那一行。
    const matchable = judgeHomeMyApps(reading, { ...APPS, spaceTitle: '加法计算器' })
    expect(matchable.saved_present).toBe(true)
    expect(matchable.passed).toBe(true)
    expect(matchable.space_row.status).toBe('selected')
    expect(matchable.space_row.identity).toBe('f01c93cb-8110-4958-939c-9f9e66551f86')
    expect(matchable.space_row.open_testid).toBe('home-myapp-open-f01c93cb-8110-4958-939c-9f9e66551f86')
    // 真实标题（BMI 计算器）命中两行 → 无法确定 → SPACE_ROW_AMBIGUOUS，不点击。
    const ambiguous = judgeHomeMyApps(reading, APPS)
    expect(ambiguous.saved_present).toBe(true)
    expect(ambiguous.passed).toBe(true) // 分区本身健康；打开步按 not_run 记
    expect(ambiguous.space_row.status).toBe('ambiguous')
    expect(ambiguous.space_row.identity).toBeNull()
    expect(ambiguous.space_row.reason).toContain('SPACE_ROW_AMBIGUOUS')
    expect(ambiguous.space_open_present).toBeNull()
  })

  test('三行无法对应（标题命中 0 行）→ SPACE_ROW_AMBIGUOUS 不点击；行都在 → home 仍 passed', () => {
    const rows = ['uuid-1', 'uuid-2', 'uuid-3'].map((id) => ({ identity: id, title: `已保存到空间 未发布 别的应用${id}`, badge: `home-myapp-badge-saved-${id}` }))
    const judgment = judgeHomeMyApps({
      ...goodReading,
      count_badge: '4',
      space_open_testids: rows.map((row) => `home-myapp-open-${row.identity}`),
      cards: rows.map((row) => ({ identity: row.identity, title: row.title, badge_testids: [row.badge], has_local_marker: false })),
      saved_badge_testids: rows.map((row) => row.badge),
    }, APPS)
    expect(judgment.passed).toBe(true)
    expect(judgment.space_row.status).toBe('ambiguous')
    expect(judgment.space_row.reason).toContain('SPACE_ROW_AMBIGUOUS')
  })

  test('零行 → saved_present=false、SPACE_ROW_NONE、passed=false', () => {
    const empty = judgeHomeMyApps({ ...goodReading, cards: [], saved_badge_testids: [], space_open_testids: [], count_badge: '1' }, APPS)
    expect(empty.saved_present).toBe(false)
    expect(empty.space_row.status).toBe('none')
    expect(empty.space_row.reason).toContain('SPACE_ROW_NONE')
    expect(empty.passed).toBe(false)
    // 有徽标但卡片结构读不到（home-myapp-card 选择器落空）→ saved_present 仍算在。
    const badgeOnly = judgeHomeMyApps({ ...goodReading, cards: [], count_badge: '1' }, APPS)
    expect(badgeOnly.saved_present).toBe(true)
  })

  test('唯一行兜底：对应不上但恰好一张 → 打开它（绝不因标题不符拒开唯一行）', () => {
    const sole = judgeHomeMyApps({
      ...goodReading,
      cards: [{ identity: 'uuid-a', title: '已保存到空间 未发布 另一个名字', badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false }],
    }, APPS)
    expect(sole.saved_present).toBe(true)
    expect(sole.space_row.status).toBe('selected')
    expect(sole.space_row.identity).toBe('uuid-a')
  })

  test('行 identity 与会话空间应用 id 相等 → 身份对号优先于标题', () => {
    const judgment = judgeHomeMyApps({
      ...goodReading,
      space_open_testids: [`home-myapp-open-${APPS.space}`, 'home-myapp-open-uuid-b'],
      count_badge: '3',
      cards: [
        { identity: APPS.space, title: '已保存到空间 未发布 某个名字', badge_testids: [`home-myapp-badge-saved-${APPS.space}`], has_local_marker: false },
        { identity: 'uuid-b', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-b'], has_local_marker: false },
      ],
      saved_badge_testids: [`home-myapp-badge-saved-${APPS.space}`, 'home-myapp-badge-saved-uuid-b'],
    }, APPS)
    expect(judgment.space_row.status).toBe('selected')
    expect(judgment.space_row.identity).toBe(APPS.space)
  })

  test('identity 重复（同一行出现两次）→ identity_unique=false → 不过', () => {
    const duplicated = judgeHomeMyApps({
      ...goodReading,
      count_badge: '3',
      cards: [
        { identity: 'uuid-a', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false },
        { identity: 'uuid-a', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false },
      ],
      saved_badge_testids: ['home-myapp-badge-saved-uuid-a', 'home-myapp-badge-saved-uuid-a'],
    }, APPS)
    expect(duplicated.identity_unique).toBe(false)
    expect(duplicated.passed).toBe(false)
  })

  test('本机项标题没出现在分区正文（localTitleSeen）→ 不过（决策 14：它参与 passed）', () => {
    const noTitle = judgeHomeMyApps({ ...goodReading, section_text: `已保存到空间 未发布 ${APPS.spaceTitle} 打开` }, APPS)
    expect(noTitle.local_title_seen).toBe(false)
    expect(noTitle.passed).toBe(false)
  })

  test('localCardTestids 排除 open/remove 按钮变体；savedCards 退化取 identity（属性优先，徽标尾段兜底）', () => {
    expect(localCardTestids(goodReading)).toEqual([`home-myapp-local-gen-ui-app-${APPS.local}`])
    expect(savedCards(goodReading).map((card) => card.identity)).toEqual(['uuid-a'])
    const fallback = savedCards({
      ...goodReading,
      cards: [{ identity: '', title: 'x', badge_testids: ['home-myapp-badge-saved-uuid-z'], has_local_marker: false }],
    })
    expect(fallback.map((card) => card.identity)).toEqual(['uuid-z'])
    expect(fallback[0]!.identity_attr_present).toBe(false)
    expect(savedCards({ ...goodReading, cards: [] })).toEqual([])
  })
})

// ------------------------------------------------------------------ 会话内嵌卡片：作用域过滤与判定

describe('作用域过滤（scopeInlineCards）：只留本会话且可见的 webview', () => {
  const raw = (over: Partial<RawWebviewFact>): RawWebviewFact => ({
    app_id: APPS.local,
    src_tail: `file:///x/genui-apps/${APPS.local}/index.html?poloSession=${SESSION_ID}`,
    session_id: SESSION_ID,
    visible: true,
    card_text: '卡片文字',
    ...over,
  })

  test('本会话且可见 → 保留；别的会话里的同款应用、隐藏页签、无 poloSession 的（首页打开的应用）→ 全部剔除', () => {
    const reading = scopeInlineCards({
      webviews: [
        raw({}),
        raw({ session_id: 'other-session' }), // 同一个应用，别的会话的页签
        raw({ visible: false }), // 早已打开、切走后仍挂着的隐藏页签
        raw({ session_id: null }), // 首页「打开」的应用，不带会话参数
      ],
      placeholders: [
        { app_id: APPS.space, visible: true },
        { app_id: 'app-hidden', visible: false },
      ] satisfies RawPlaceholderFact[],
      text: '线程文字',
    }, SESSION_ID)
    expect(reading.webviews).toHaveLength(1)
    expect(reading.webviews[0]!.appId).toBe(APPS.local)
    expect(reading.webviews[0]!.session_match).toBe(true)
    expect(reading.webviews[0]!.visible).toBe(true)
    expect(reading.webviews[0]!.card_text).toBe('卡片文字')
    expect(reading.placeholders).toEqual([APPS.space])
    expect(reading.text).toBe('线程文字')
  })

  test('空输入 → 空读数（不崩）', () => {
    expect(scopeInlineCards({ webviews: [], placeholders: [], text: '' }, SESSION_ID)).toEqual({ webviews: [], placeholders: [], text: '' })
  })
})

describe('会话卡片判定（judgeSessionCards）', () => {
  const webviews = [
    { appId: APPS.local, src_tail: `file:///x/genui-apps/${APPS.local}/index.html?poloCard=1&poloSession=${SESSION_ID}`, session_match: true as const, visible: true as const, card_text: '卡片文字一切正常' },
    { appId: APPS.space, src_tail: `file:///x/genui-apps/${APPS.space}/index.html?poloCard=2&poloSession=${SESSION_ID}`, session_match: true as const, visible: true as const, card_text: '卡片文字一切正常' },
  ]

  test('两个应用都内嵌、无占位条、无错误文字 → passed', () => {
    const judgment = judgeSessionCards(webviews, [], '卡片正文一切正常', APPS)
    expect(judgment.passed).toBe(true)
    expect(judgment.local_inline).toBe(true)
    expect(judgment.space_inline).toBe(true)
  })

  test('只剩占位条（webview 没了）→ 不过', () => {
    const judgment = judgeSessionCards([], [APPS.local, APPS.space], '', APPS)
    expect(judgment.passed).toBe(false)
    expect(judgment.local_inline).toBe(false)
  })

  test('webview 还在但本应用出现占位条 → 不内嵌（占位条件不能删）', () => {
    const judgment = judgeSessionCards(webviews, [APPS.local], '', APPS)
    expect(judgment.local_inline).toBe(false)
    expect(judgment.space_inline).toBe(true)
    expect(judgment.passed).toBe(false)
  })

  test('同款 webview 属于别的会话 / 不可见 → 不算内嵌（scoped 事实进判定）', () => {
    const otherSession = judgeSessionCards([{ ...webviews[0]!, session_match: false }], [], '', APPS)
    expect(otherSession.local_inline).toBe(false)
    expect(otherSession.passed).toBe(false)
    const hidden = judgeSessionCards([{ ...webviews[0]!, visible: false }], [], '', APPS)
    expect(hidden.local_inline).toBe(false)
    expect(hidden.passed).toBe(false)
  })

  test('错误文字只看各卡片自身：卡片干净而历史会话原文带错误 → 不算（决策 16 的作用域）', () => {
    const historical = judgeSessionCards(webviews, [], '上一轮说过：此应用无法加载，请重试', APPS)
    expect(historical.error_text_found).toBe(false)
    expect(historical.passed).toBe(true)
  })

  test('卡片自身出现加载错误文字 → 不过且原样记下', () => {
    const withError = judgeSessionCards(
      [{ ...webviews[0]!, card_text: '卡片里写着：此应用无法加载，请重试' }, webviews[1]!],
      [],
      '',
      APPS,
    )
    expect(withError.error_text_found).toBe(true)
    expect(withError.error_matches).toContain('此应用无法加载')
    expect(withError.passed).toBe(false)
  })

  test('只渲染了一个应用 → 不过', () => {
    const judgment = judgeSessionCards([webviews[0]!], [], '', APPS)
    expect(judgment.passed).toBe(false)
    expect(judgment.space_inline).toBe(false)
  })
})

describe('稳定轮询（waitForStableRead）：连续两次一致才收，超时返回最后一份', () => {
  test('第三起读数稳定 → 返回稳定值，且确实多轮询了几次', async () => {
    let calls = 0
    const read = async (): Promise<{ n: number }> => {
      calls += 1
      return { n: calls < 3 ? calls : 3 }
    }
    const value = await waitForStableRead(read, 5000, 10)
    expect(value.n).toBe(3)
    expect(calls).toBeGreaterThanOrEqual(3)
  })

  test('一直变 → 到期返回最后一份（不抛错，判定交给下游）', async () => {
    let calls = 0
    const read = async (): Promise<{ n: number }> => {
      calls += 1
      return { n: calls }
    }
    const value = await waitForStableRead(read, 200, 50)
    expect(value.n).toBe(calls)
    expect(calls).toBeGreaterThan(1)
  })
})

// ------------------------------------------------------------------ 「打开」点击判定（本机项 / 空间行共用）

describe('「打开」判定（judgeAppOpen 共用规则）：顶层页签 (a) / 右栏 (b) / not_run', () => {
  const APP = { appId: APPS.local, title: APPS.localTitle, tabIdentity: { kind: 'gen-ui-app' as const, appId: APPS.local } }
  const SPACE_APP = { appId: APPS.space, title: APPS.spaceTitle, tabIdentity: { kind: 'product-space-app' as const, title: APPS.spaceTitle } }
  const appUrl = `file:///x/genui-apps/${APPS.local}/index.html?poloSession=${SESSION_ID}`
  const mainUrl = 'file:///app/renderer/index.html'
  const runtimeUrl = 'http://127.0.0.1:5173/index.html'
  const mkTarget = (type: string, url: string, id: string) => ({ type, url, target_id: id })
  const topTabOf = (over: Partial<{ strip_readable: boolean; app_ids_readable: boolean; matched_tab_ids: string[]; active_matched_count: number; identity_ambiguous: boolean }> = {}): AppOpenTopTabFact => ({
    strip_readable: true,
    app_ids_readable: true,
    matched_tab_ids: [],
    active_matched_count: 0,
    identity_ambiguous: false,
    ...over,
  })
  const domOf = (
    top: Partial<AppOpenTopTabFact>,
    rest: Partial<{ active_tab_title_hit: boolean; native_surface: boolean; visible_webview_hit: boolean }> = {},
  ): AppOpenDomFact => ({
    top_tab: topTabOf(top),
    active_tab_title_hit: false,
    native_surface: false,
    visible_webview_hit: false,
    ...rest,
  })
  const cleanTargets = (): AppOpenTargetFact[] => [mkTarget('page', mainUrl, 'main')]

  test('(a) gen-ui 成立：本机应用页签（data-tab-id=gen-ui-app-<appId>）当前且激活 + 应用 URL 目标在 → passed via top_tab', () => {
    const after = [...cleanTargets(), mkTarget('webview', appUrl, 'guest-new')]
    const dom = domOf({ matched_tab_ids: [`gen-ui-app-${APPS.local}`], active_matched_count: 1 })
    const judgment = judgeAppOpen(cleanTargets(), after, APP, dom, [])
    expect(judgment.passed).toBe(true)
    expect(judgment.via).toBe('top_tab')
    expect(judgment.not_run).toBe(false)
    expect(judgment.top_tab_active).toBe(true)
    expect(judgment.new_target_seen).toBe(true)
    expect(judgment.matched_url_tail).toBe(appUrl.slice(-120))
  })

  test('(a) gen-ui 语义新目标：页签激活、URL 不带 /genui-apps/、新目标 guest 标题命中 → passed', () => {
    const after = [...cleanTargets(), mkTarget('webview', runtimeUrl, 'rt-new')]
    const dom = domOf({ matched_tab_ids: [`gen-ui-app-${APPS.local}`], active_matched_count: 1 })
    const hit = judgeAppOpen(cleanTargets(), after, APP, dom, [], { target_id: 'rt-new', title_seen: true })
    expect(hit.passed).toBe(true)
    // 同一新目标标题没命中 → 目标证据不成立 → 不过。
    const miss = judgeAppOpen(cleanTargets(), after, APP, dom, [], { target_id: 'rt-new', title_seen: false })
    expect(miss.passed).toBe(false)
    // 点击前就在的目标：标题命中也不算「新的 webview 目标」。
    const before = [...cleanTargets(), mkTarget('webview', runtimeUrl, 'rt-old')]
    const stale = judgeAppOpen(before, before, APP, dom, [], { target_id: 'rt-old', title_seen: true })
    expect(stale.passed).toBe(false)
    // guest 附着的目标不是 webview/page 类型（如 service_worker）→ 不算目标证据。
    const svc = [...cleanTargets(), mkTarget('service_worker', runtimeUrl, 'svc-new')]
    const nonAppType = judgeAppOpen(cleanTargets(), svc, APP, dom, [], { target_id: 'svc-new', title_seen: true })
    expect(nonAppType.passed).toBe(false)
  })

  test('(a) 空间保存行成立：product-space-app- 前缀 + webapp 页签激活 + 新运行时 http 目标 → passed', () => {
    const after = [...cleanTargets(), mkTarget('webview', runtimeUrl, 'rt-new')]
    const dom = domOf({ matched_tab_ids: ['product-space-app-abc123'], active_matched_count: 1 })
    const fresh = judgeAppOpen(cleanTargets(), after, SPACE_APP, dom, [])
    expect(fresh.passed).toBe(true)
    expect(fresh.via).toBe('top_tab')
    expect(fresh.new_target_seen).toBe(true)
    // guest 标题命中也是目标证据（健康在调用方另查必须通过）。
    const viaGuest = judgeAppOpen(cleanTargets(), after, SPACE_APP, dom, [], { target_id: 'rt-new', title_seen: true })
    expect(viaGuest.passed).toBe(true)
  })

  test('(a) 空间保存行复用已有页签：无新目标，页签点击后 data-active=true + guest 标题命中 → passed；标题没命中 → failed', () => {
    const dom = domOf({ matched_tab_ids: ['product-space-app-reused'], active_matched_count: 1 })
    const before = [...cleanTargets(), mkTarget('webview', runtimeUrl, 'rt-old')]
    const reused = judgeAppOpen(before, before, SPACE_APP, dom, [], { target_id: 'rt-old', title_seen: true })
    expect(reused.passed).toBe(true)
    expect(reused.via).toBe('top_tab')
    expect(reused.new_target_seen).toBe(false)
    // 复用路径的 guest 标题没命中 → 目标证据不成立 → 不过（不能只靠页签激活）。
    const noHit = judgeAppOpen(before, before, SPACE_APP, dom, [], { target_id: 'rt-old', title_seen: false })
    expect(noHit.passed).toBe(false)
    // 页签在但没被前置激活（data-active=false）→ 不过。
    const inactive = judgeAppOpen(before, before, SPACE_APP, domOf({ matched_tab_ids: ['product-space-app-reused'], active_matched_count: 0 }), [], { target_id: 'rt-old', title_seen: true })
    expect(inactive.passed).toBe(false)
  })

  test('空间保存行同名页签两条（data-tab-id 每次随机、标题同名）→ not_run（SPACE_TAB_AMBIGUOUS），不判 failed', () => {
    const dom = domOf({ matched_tab_ids: [], active_matched_count: 0, identity_ambiguous: true })
    const judgment = judgeAppOpen(cleanTargets(), cleanTargets(), SPACE_APP, dom, [])
    expect(judgment.not_run).toBe(true)
    expect(judgment.passed).toBe(false)
    expect(judgment.not_run_code).toBe('SPACE_TAB_AMBIGUOUS')
    expect(judgment.not_run_reason).toContain('同名应用页签多条')
    expect(judgment.via).toBeNull()
  })

  test('空间保存行标题不符（页签条里没有同名的 product-space-app webapp 页签）→ failed（不是 not_run）', () => {
    const judgment = judgeAppOpen(cleanTargets(), cleanTargets(), SPACE_APP, domOf({}), [])
    expect(judgment.passed).toBe(false)
    expect(judgment.not_run).toBe(false)
    expect(judgment.via).toBeNull()
  })

  test('页签激活但没有任何目标证据（URL 与新目标标题都没有）→ 不过（不能只靠页签）', () => {
    const dom = domOf({ matched_tab_ids: [`gen-ui-app-${APPS.local}`], active_matched_count: 1 })
    const judgment = judgeAppOpen(cleanTargets(), cleanTargets(), APP, dom, [])
    expect(judgment.passed).toBe(false)
    expect(judgment.target_seen).toBe(false)
  })

  test('仅 (b) 成立：右栏页签激活 + 原生载体在 + 可见 webview 命中 → passed via pane_tab（顶层页签没激活也算）', () => {
    const dom = domOf({}, { active_tab_title_hit: true, native_surface: true, visible_webview_hit: true })
    const judgment = judgeAppOpen(cleanTargets(), cleanTargets(), APP, dom, [])
    expect(judgment.passed).toBe(true)
    expect(judgment.via).toBe('pane_tab')
    expect(judgment.pane_tab_active).toBe(true)
  })

  test('(b) 缺一件（载体 / webview / 页签）→ 不成立；两路都不成立 → failed（不是 not_run）', () => {
    const base = { active_tab_title_hit: true, native_surface: true, visible_webview_hit: true }
    expect(judgeAppOpen(cleanTargets(), cleanTargets(), APP, domOf({}, { ...base, native_surface: false }), []).passed).toBe(false)
    expect(judgeAppOpen(cleanTargets(), cleanTargets(), APP, domOf({}, { ...base, visible_webview_hit: false }), []).passed).toBe(false)
    expect(judgeAppOpen(cleanTargets(), cleanTargets(), APP, domOf({}, { ...base, active_tab_title_hit: false }), []).passed).toBe(false)
    const neither = judgeAppOpen(cleanTargets(), cleanTargets(), APP, domOf({}), [])
    expect(neither.passed).toBe(false)
    expect(neither.not_run).toBe(false)
    expect(neither.via).toBeNull()
  })

  test('读不到页签条且右栏路径不成立 → not_run（构建不带页签标识，不判 failed）', () => {
    const judgment = judgeAppOpen(cleanTargets(), cleanTargets(), APP, domOf({ strip_readable: false }), [])
    expect(judgment.not_run).toBe(true)
    expect(judgment.passed).toBe(false)
    expect(judgment.via).toBeNull()
    expect(judgment.not_run_code).toBe('TOPBAR_TAB_STRIP_NOT_READABLE')
    expect(judgment.not_run_reason).toContain('页签标识')
    expect(judgment.observed).toContain('not_run')
  })

  test('读不到页签条但右栏路径成立 → 仍按 (b) passed（右栏事实不依赖页签条）', () => {
    const dom = domOf({ strip_readable: false }, { active_tab_title_hit: true, native_surface: true, visible_webview_hit: true })
    const judgment = judgeAppOpen(cleanTargets(), cleanTargets(), APP, dom, [])
    expect(judgment.passed).toBe(true)
    expect(judgment.via).toBe('pane_tab')
    expect(judgment.not_run).toBe(false)
  })

  test('点击前就有同应用 guest、页签没激活、右栏不成立 → 不过（旧 guest 不抵通过条件）', () => {
    const before = [...cleanTargets(), mkTarget('webview', appUrl, 'guest-old')]
    const judgment = judgeAppOpen(before, before, APP, domOf({ matched_tab_ids: [`gen-ui-app-${APPS.local}`], active_matched_count: 0 }), [])
    expect(judgment.passed).toBe(false)
    expect(judgment.target_seen).toBe(true)
    expect(judgment.new_target_seen).toBe(false)
  })

  test('错误 toast（data-type=error 或错误文案）→ 不过；良性 toast 不影响', () => {
    const after = [...cleanTargets(), mkTarget('webview', appUrl, 'guest-new')]
    const dom = domOf({ matched_tab_ids: [`gen-ui-app-${APPS.local}`], active_matched_count: 1 })
    const byType = judgeAppOpen(cleanTargets(), after, APP, dom, [{ type: 'error', text: '打开失败' }])
    expect(byType.passed).toBe(false)
    expect(byType.error_toast).toBe(true)
    const byText = judgeAppOpen(cleanTargets(), after, APP, dom, [{ type: null, text: '此应用无法加载' }])
    expect(byText.passed).toBe(false)
    const benign = judgeAppOpen(cleanTargets(), after, APP, dom, [{ type: 'success', text: '已完成' }])
    expect(benign.passed).toBe(true)
    expect(benign.error_toast).toBe(false)
  })
})

describe('guest 附着对象挑选（pickAppOpenGuestFact，按身份两套兜底）', () => {
  const mainUrl = 'file:///app/renderer/index.html'
  const mkTarget = (type: string, url: string, id: string) => ({ type, url, target_id: id })
  const genUi = { kind: 'gen-ui-app' as const, appId: APPS.local }
  const space = { kind: 'product-space-app' as const, title: APPS.spaceTitle }

  test('gen-ui 模式：新应用 URL 目标优先 → 任一应用 URL 目标 → 新 webview → null', () => {
    const appUrl = `file:///x/genui-apps/${APPS.local}/index.html`
    const main = mkTarget('page', mainUrl, 'main')
    const both = [main, mkTarget('webview', appUrl, 'guest-old'), mkTarget('webview', appUrl, 'guest-new')]
    expect(pickAppOpenGuestFact([main, mkTarget('webview', appUrl, 'guest-old')], both, APPS.local, genUi)?.target_id).toBe('guest-new')
    const oldOnly = [main, mkTarget('webview', appUrl, 'guest-old')]
    expect(pickAppOpenGuestFact(oldOnly, oldOnly, APPS.local, genUi)?.target_id).toBe('guest-old')
    expect(pickAppOpenGuestFact([main], [main], APPS.local, genUi)).toBeNull()
  })

  test('space 模式：新目标（任意 URL）优先；复用已有页签时没有新目标 → 附着本机运行时 http://127.0.0.1: 目标', () => {
    const main = mkTarget('page', mainUrl, 'main')
    // fresh：新出现的 http 运行时目标。
    const fresh = [main, mkTarget('webview', 'http://127.0.0.1:5173/', 'rt-new')]
    expect(pickAppOpenGuestFact([main], fresh, APPS.space, space)?.target_id).toBe('rt-new')
    // 复用：没有新目标 → 附着任一 http://127.0.0.1: 目标（guest 标题另查裁决）。
    const reused = [main, mkTarget('webview', 'http://127.0.0.1:5173/', 'rt-old')]
    expect(pickAppOpenGuestFact(reused, reused, APPS.space, space)?.target_id).toBe('rt-old')
    // 什么都没有 → null。
    expect(pickAppOpenGuestFact([main], [main], APPS.space, space)).toBeNull()
  })
})

describe('顶层应用页签身份匹配（matchTopbarTabs，读者与判定共用的对号规则）', () => {
  const tab = (over: Partial<RawTopbarTab>): RawTopbarTab => ({ tab_id: '', tab_type: null, app_id: null, text: '', active: false, ...over })
  const genUi = { kind: 'gen-ui-app' as const, appId: APPS.local }
  const space = { kind: 'product-space-app' as const, title: APPS.spaceTitle }
  const raw = (tabs: RawTopbarTab[]): { strip_readable: boolean; tabs: RawTopbarTab[] } => ({ strip_readable: tabs.length > 0, tabs })

  test('gen-ui-app：data-app-id 精确等于 gen-ui-app-<appId> 才算；页签 id 是随机的 webapp-<uuid>（2026-12-13 发版构建实跑事实），不看标题文字', () => {
    const hit = matchTopbarTabs(raw([tab({ tab_id: 'webapp-1f0c4b6e-9f4f-4b3a-9c2d-7e5a1b2c3d4e', tab_type: 'webapp', app_id: `gen-ui-app-${APPS.local}`, text: '别的文字', active: true })]), genUi, APPS.localTitle)
    expect(hit.matched_tab_ids).toEqual(['webapp-1f0c4b6e-9f4f-4b3a-9c2d-7e5a1b2c3d4e'])
    expect(hit.active_matched_count).toBe(1)
    expect(hit.identity_ambiguous).toBe(false)
    const miss = matchTopbarTabs(raw([tab({ tab_id: 'webapp-8b1d0c27-5e3a-4f62-9a71-c4d2e0f1a2b3', tab_type: 'webapp', app_id: 'gen-ui-app-other-app', text: APPS.localTitle })]), genUi, APPS.localTitle)
    expect(miss.matched_tab_ids).toEqual([])
  })

  test('gen-ui-app：整条页签条都不带 data-app-id（旧构建）→ app_ids_readable=false，判定按 not_run 拒绝', () => {
    const legacy = matchTopbarTabs(raw([tab({ tab_id: 'webapp-old', tab_type: 'webapp', text: APPS.localTitle, active: true })]), genUi, APPS.localTitle)
    expect(legacy.matched_tab_ids).toEqual([])
    expect(legacy.app_ids_readable).toBe(false)
    expect(matchTopbarTabs(raw([tab({ tab_id: 'webapp-new', tab_type: 'webapp', app_id: 'gen-ui-app-x', text: '', active: false })]), genUi, APPS.localTitle).app_ids_readable).toBe(true)
  })

  test('product-space-app：前缀 + data-tab-type=webapp + 标题==应用名 三条同时成立才算（data-app-id 是产物实例 id，旅程对不上，不参与）', () => {
    const hit = matchTopbarTabs(raw([tab({ tab_id: 'product-space-app-abc', tab_type: 'webapp', app_id: 'ed1951af-31e8-47f2-a638-797da3b15a70', text: APPS.spaceTitle, active: true })]), space, APPS.spaceTitle)
    expect(hit.matched_tab_ids).toEqual(['product-space-app-abc'])
    // 缺任何一条都不算：类型不对 / 标题不符 / 前缀不对。
    expect(matchTopbarTabs(raw([tab({ tab_id: 'product-space-app-abc', tab_type: 'project', text: APPS.spaceTitle })]), space, APPS.spaceTitle).matched_tab_ids).toEqual([])
    expect(matchTopbarTabs(raw([tab({ tab_id: 'product-space-app-abc', tab_type: 'webapp', text: '别的应用' })]), space, APPS.spaceTitle).matched_tab_ids).toEqual([])
    expect(matchTopbarTabs(raw([tab({ tab_id: 'webapp-xyz', tab_type: 'webapp', text: APPS.spaceTitle })]), space, APPS.spaceTitle).matched_tab_ids).toEqual([])
    // 标题比对是空白折叠后的全等，不是 includes。
    expect(matchTopbarTabs(raw([tab({ tab_id: 'product-space-app-abc', tab_type: 'webapp', text: `  ${APPS.spaceTitle}  ` })]), space, APPS.spaceTitle).matched_tab_ids).toEqual(['product-space-app-abc'])
    expect(matchTopbarTabs(raw([tab({ tab_id: 'product-space-app-abc', tab_type: 'webapp', text: `${APPS.spaceTitle} 后缀` })]), space, APPS.spaceTitle).matched_tab_ids).toEqual([])
  })

  test('同名应用页签两条（id 每次随机、标题同名）→ identity_ambiguous，判定按 not_run 记', () => {
    const ambiguous = matchTopbarTabs(raw([
      tab({ tab_id: 'product-space-app-a', tab_type: 'webapp', text: APPS.spaceTitle, active: true }),
      tab({ tab_id: 'product-space-app-b', tab_type: 'webapp', text: APPS.spaceTitle, active: false }),
    ]), space, APPS.spaceTitle)
    expect(ambiguous.identity_ambiguous).toBe(true)
    expect(ambiguous.matched_tab_ids).toEqual(['product-space-app-a', 'product-space-app-b'])
    expect(ambiguous.active_matched_count).toBe(1)
  })

  test('strip_readable 取自原始读数（页签条一个元素都没有 → false）', () => {
    expect(matchTopbarTabs({ strip_readable: false, tabs: [] }, genUi, APPS.localTitle).strip_readable).toBe(false)
    expect(matchTopbarTabs(raw([tab({ tab_id: 'home', tab_type: 'home', text: '首页' })]), genUi, APPS.localTitle).strip_readable).toBe(true)
  })
})

// ------------------------------------------------------------------ guest（应用本体）健康判定

describe('guest 健康判定（judgeGuestHealth）：错误页与空白正文必须失败', () => {
  const healthy = {
    app_id: APPS.local,
    ready_state: 'complete',
    protocol: 'file:',
    body_chars: 420,
    title: '随机密码生成器',
    body_head: '随机密码生成器 生成一个 16 位密码',
  }

  test('complete + 非 chrome-error + 有正文 + 标题在 → passed', () => {
    const judgment = judgeGuestHealth(healthy, APPS.localTitle)
    expect(judgment.passed).toBe(true)
    expect(judgment.title_seen).toBe(true)
    expect(judgment.observed).toContain('complete')
  })

  test('chrome-error: 协议（错误页）→ 不过', () => {
    const judgment = judgeGuestHealth({ ...healthy, protocol: 'chrome-error:' }, APPS.localTitle)
    expect(judgment.passed).toBe(false)
    expect(judgment.not_error_page).toBe(false)
  })

  test('空白正文 → 不过', () => {
    const judgment = judgeGuestHealth({ ...healthy, body_chars: 0, body_head: '' }, APPS.localTitle)
    expect(judgment.passed).toBe(false)
    expect(judgment.has_body).toBe(false)
  })

  test('readyState 未完成 → 不过', () => {
    const judgment = judgeGuestHealth({ ...healthy, ready_state: 'loading' }, APPS.localTitle)
    expect(judgment.passed).toBe(false)
    expect(judgment.complete).toBe(false)
  })

  test('期望标题不在 guest（标题与正文开头都没有）→ 不过；期望未知 → title_seen=null 且不参与判定', () => {
    const wrongApp = judgeGuestHealth({ ...healthy, title: '别的应用', body_head: '别的应用的正文' }, APPS.localTitle)
    expect(wrongApp.title_seen).toBe(false)
    expect(wrongApp.passed).toBe(false)
    const unknown = judgeGuestHealth({ ...healthy, title: '随便什么', body_head: '随便什么' }, null)
    expect(unknown.title_seen).toBeNull()
    expect(unknown.passed).toBe(true)
  })

  test('标题不在 <title> 但在正文开头 → 也算见到', () => {
    const inBody = judgeGuestHealth({ ...healthy, title: 'genui app', body_head: `${APPS.localTitle} 的界面` }, APPS.localTitle)
    expect(inBody.title_seen).toBe(true)
    expect(inBody.passed).toBe(true)
  })
})

// ------------------------------------------------------------------ 右栏页签与画布目标判定

describe('右栏打开判定（judgePaneOpen）', () => {
  const canvasUrl = `file:///x/genui-apps/${APPS.space}/index.html?poloCard=${APPS.space}-canvas-abc123&poloSession=${SESSION_ID}`
  const targets = [{ type: 'webview', url: canvasUrl }]

  test('页签 + 原生载体 + 画布目标都在 → passed', () => {
    const judgment = judgePaneOpen({ tab_present: true, native_surface: true }, targets, APPS.space, SESSION_ID)
    expect(judgment.passed).toBe(true)
    expect(judgment.canvas_url_tail).toBe(canvasUrl.slice(-120))
  })

  test('缺页签或缺原生载体或缺目标 → 都不过', () => {
    expect(judgePaneOpen({ tab_present: false, native_surface: true }, targets, APPS.space, SESSION_ID).passed).toBe(false)
    expect(judgePaneOpen({ tab_present: true, native_surface: false }, targets, APPS.space, SESSION_ID).passed).toBe(false)
    expect(judgePaneOpen({ tab_present: true, native_surface: true }, [{ type: 'page', url: 'https://example.com' }], APPS.space, SESSION_ID).passed).toBe(false)
  })

  test('目标 URL 不带本应用的 poloCard 前缀 → 不算', () => {
    const otherApp = canvasUrl.replace(APPS.space, APPS.local)
    expect(judgePaneOpen({ tab_present: true, native_surface: true }, [{ type: 'webview', url: otherApp }], APPS.space, SESSION_ID).canvas_target).toBe(false)
  })
})

// ------------------------------------------------------------------ 提示快照判定

describe('提示/错误/「画布」快照判定（judgePromptReadings，界面文字与历史会话原文分账）', () => {
  const clean: PromptReading[] = [
    { stage: 'home', migration_matches: [], alert_texts: [], toast_texts: [], canvas_matches: [] },
    { stage: 'session', migration_matches: [], alert_texts: [], toast_texts: [], canvas_matches: [] },
  ]

  test('全程无提示 → passed', () => {
    const judgment = judgePromptReadings(clean)
    expect(judgment.passed).toBe(true)
    expect(judgment.observed).toContain('[home] 无提示')
  })

  test('一份读数都没有 → 不判过（没有证据 ≠ 通过）', () => {
    const judgment = judgePromptReadings([])
    expect(judgment.passed).toBe(false)
    expect(judgment.observed).toContain('无读数')
  })

  test('迁移提示 / toast / alert 出现 → 不过且原样记录', () => {
    const withMigration = judgePromptReadings([{ ...clean[0]!, migration_matches: [{ where: 'ui', context: '检测到数据正在 迁移…' }] }])
    expect(withMigration.passed).toBe(false)
    expect(withMigration.migration_found).toBe(true)
    expect(withMigration.observed).toContain('迁移')
    const withToast = judgePromptReadings([{ ...clean[0]!, toast_texts: ['加载失败'] }])
    expect(withToast.passed).toBe(false)
    expect(withToast.observed).toContain('加载失败')
    const withAlert = judgePromptReadings([{ ...clean[1]!, alert_texts: ['升级出错'] }])
    expect(withAlert.passed).toBe(false)
  })

  test('「画布」在界面文字 → 不过；只在历史会话原文 → 如实记录但不判失败', () => {
    const uiCanvas = judgePromptReadings([{ ...clean[0]!, canvas_matches: [{ where: 'ui', context: '旧版 画布应用 设置' }] }])
    expect(uiCanvas.passed).toBe(false)
    expect(uiCanvas.canvas_found).toBe(true)
    const threadCanvas = judgePromptReadings([
      { ...clean[0]!, canvas_matches: [{ where: 'thread', context: '可以点开右侧画布放大使用' }] },
      { ...clean[1]!, canvas_matches: [{ where: 'thread', context: '卡片在下方，同样可以点开画布' }] },
    ])
    expect(threadCanvas.passed).toBe(true)
    expect(threadCanvas.canvas_found).toBe(false)
    expect(threadCanvas.observed).toContain('会话内容 2 处')
  })

  test('界面与会话原文都命中 → 不过（界面命中说了算，会话原文不抵消）', () => {
    const mixed = judgePromptReadings([{ ...clean[0]!, canvas_matches: [
      { where: 'thread', context: '历史消息里的 画布' },
      { where: 'ui', context: '界面上的 画布' },
    ] }])
    expect(mixed.passed).toBe(false)
    expect(mixed.canvas_found).toBe(true)
    expect(mixed.observed).toContain('会话内容 1 处')
  })
})

// ------------------------------------------------------------------ run 身份（混批证据拒绝）

describe('run 身份判定（judgeRunIdentity）：run_id 与构建 sha256 对账', () => {
  test('四个文件同一 run_id、sha 一致 → consistent（quit 缺席不算问题）', () => {
    const judgment = judgeRunIdentity({
      restore_run_id: 'r1',
      switch_run_id: 'r1',
      verify_run_id: 'r1',
      quit_run_id: undefined,
      switch_main_sha256: 'sha-a',
      verify_main_sha256: 'sha-a',
    })
    expect(judgment.consistent).toBe(true)
    expect(judgment.problems).toEqual([])
  })

  test('run_id 不一致 / 缺 run_id → 列出问题', () => {
    const mismatched = judgeRunIdentity({ restore_run_id: 'r1', switch_run_id: 'r2', verify_run_id: 'r1', switch_main_sha256: 'sha-a', verify_main_sha256: 'sha-a' })
    expect(mismatched.consistent).toBe(false)
    expect(mismatched.problems.join()).toContain('run_id 不一致')
    const missing = judgeRunIdentity({ restore_run_id: null, switch_run_id: 'r1', verify_run_id: 'r1', switch_main_sha256: 'sha-a', verify_main_sha256: 'sha-a' })
    expect(missing.consistent).toBe(false)
    expect(missing.problems.join()).toContain('restore/result.json 缺 run_id')
  })

  test('verify 记录的构建 sha ≠ switch 观测值 → 问题（是错误，不是 passed）', () => {
    const judgment = judgeRunIdentity({ restore_run_id: 'r1', switch_run_id: 'r1', verify_run_id: 'r1', switch_main_sha256: 'sha-a', verify_main_sha256: 'sha-b' })
    expect(judgment.consistent).toBe(false)
    expect(judgment.problems.join()).toContain('sha256 与 switch 观测值不一致')
  })

  test('quit 在场时必须同 run_id；在场但没写 run_id 也是问题', () => {
    const same = judgeRunIdentity({ restore_run_id: 'r1', switch_run_id: 'r1', verify_run_id: 'r1', quit_run_id: 'r1', switch_main_sha256: 'sha-a', verify_main_sha256: 'sha-a' })
    expect(same.consistent).toBe(true)
    const different = judgeRunIdentity({ restore_run_id: 'r1', switch_run_id: 'r1', verify_run_id: 'r1', quit_run_id: 'r9', switch_main_sha256: 'sha-a', verify_main_sha256: 'sha-a' })
    expect(different.consistent).toBe(false)
    expect(different.problems.join()).toContain('quit/result.json 的 run_id')
    const noId = judgeRunIdentity({ restore_run_id: 'r1', switch_run_id: 'r1', verify_run_id: 'r1', quit_run_id: null, switch_main_sha256: 'sha-a', verify_main_sha256: 'sha-a' })
    expect(noId.consistent).toBe(false)
    expect(noId.problems.join()).toContain('没有 run_id')
  })

  test('persisted_run_id（run.json）在场：四步都必须等于它；不一致逐个点名', () => {
    const base = { switch_main_sha256: 'sha-a', verify_main_sha256: 'sha-a' }
    const allMatch = judgeRunIdentity({ restore_run_id: 'r1', switch_run_id: 'r1', verify_run_id: 'r1', quit_run_id: 'r1', ...base, persisted_run_id: 'r1' })
    expect(allMatch.consistent).toBe(true)
    const staleSwitch = judgeRunIdentity({ restore_run_id: 'r2', switch_run_id: 'r1', verify_run_id: 'r2', quit_run_id: 'r2', ...base, persisted_run_id: 'r2' })
    expect(staleSwitch.consistent).toBe(false)
    expect(staleSwitch.problems.join()).toContain('switch/result.json 的 run_id 与 run.json 持久化的不一致')
    // run.json 不在（persisted_run_id 缺省/null）→ 退回四步互相对账，不新增检查。
    const noPersisted = judgeRunIdentity({ restore_run_id: 'r1', switch_run_id: 'r1', verify_run_id: 'r1', ...base })
    expect(noPersisted.consistent).toBe(true)
  })
})

// ------------------------------------------------------------------ 升级运行标识（run.json）与证据链路

describe('升级运行标识（run.json）：restore 生成、其余步沿用、重跑作废', () => {
  const newEvidenceDir = (): string => mkdtempSync(join(tmpdir(), 'upgrade-run-test-'))
  const stepResult = (dir: string, step: string, runId: string, extra: Record<string, unknown> = {}): void => {
    mkdirSync(join(dir, step), { recursive: true })
    writeFileSync(join(dir, step, 'result.json'), JSON.stringify({ status: 'ok', ok: true, run_id: runId, ...extra }), { mode: 0o600 })
  }

  test('startUpgradeRun：写 run.json（0600）并带 instance 元数据；requireUpgradeRunId 读回同一个 id', () => {
    const dir = newEvidenceDir()
    try {
      const started = startUpgradeRun(dir, 'run-1', '2026-12-12T00:00:00Z', { instance: 973, instance_root: '/tmp/acc' })
      expect(started.previous_run_id).toBeNull()
      expect(started.archived).toEqual([])
      const record = readUpgradeRunRecord(dir)
      expect(record?.run_id).toBe('run-1')
      expect(record?.instance).toBe(973)
      expect(requireUpgradeRunId(dir)).toBe('run-1')
      expect(statSync(join(dir, 'upgrade', 'run.json')).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('缺 run.json → requireUpgradeRunId 抛 RUN_NOT_STARTED（switch/verify/quit 动实例之前拒绝）；坏文件同样拒', () => {
    const dir = newEvidenceDir()
    try {
      expect(() => requireUpgradeRunId(dir)).toThrow(/RUN_NOT_STARTED|run\.json/)
      // run.json 在但内容坏 / 缺 run_id 字段 → 同样视为运行没开始。
      mkdirSync(join(dir, 'upgrade'), { recursive: true })
      writeFileSync(join(dir, 'upgrade', 'run.json'), '{not json', { mode: 0o600 })
      expect(() => requireUpgradeRunId(dir)).toThrow(/RUN_NOT_STARTED|run\.json/)
      writeFileSync(join(dir, 'upgrade', 'run.json'), JSON.stringify({ started_at: 'x' }), { mode: 0o600 })
      expect(() => requireUpgradeRunId(dir)).toThrow(/RUN_NOT_STARTED|run\.json/)
      expect(readUpgradeRunRecord(dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('previousRunArchiveTargets：result.json → result.prev-<旧id>.json；conclusions.json 同理；不安全字符折成 -', () => {
    const targets = previousRunArchiveTargets(
      ['restore/result.json', 'switch/result.json', 'verify/result.json', 'quit/result.json', 'upgrade/result.json', 'upgrade/conclusions.json'],
      '272d4929-8bd1-4bc2-ac08-f4e942b06ea7',
    )
    expect(targets).toEqual([
      { from: 'restore/result.json', to: 'restore/result.prev-272d4929-8bd1-4bc2-ac08-f4e942b06ea7.json' },
      { from: 'switch/result.json', to: 'switch/result.prev-272d4929-8bd1-4bc2-ac08-f4e942b06ea7.json' },
      { from: 'verify/result.json', to: 'verify/result.prev-272d4929-8bd1-4bc2-ac08-f4e942b06ea7.json' },
      { from: 'quit/result.json', to: 'quit/result.prev-272d4929-8bd1-4bc2-ac08-f4e942b06ea7.json' },
      { from: 'upgrade/result.json', to: 'upgrade/result.prev-272d4929-8bd1-4bc2-ac08-f4e942b06ea7.json' },
      { from: 'upgrade/conclusions.json', to: 'upgrade/conclusions.prev-272d4929-8bd1-4bc2-ac08-f4e942b06ea7.json' },
    ])
    const odd = previousRunArchiveTargets(['restore/result.json'], 'bad/id with 空格')
    expect(odd[0]!.to).toBe('restore/result.prev-bad-id-with.json')
    expect(previousRunArchiveTargets(['switch/login/login-result.json'], 'r1')).toEqual([]) // 非 step 结果不动
  })

  test('中途重跑 restore：旧 run 的各步结果挪开为 *.prev-<旧id>.json，run.json 换新 id，旧结果不被沿用', () => {
    const dir = newEvidenceDir()
    try {
      startUpgradeRun(dir, 'run-1', '2026-12-12T00:00:00Z')
      stepResult(dir, 'restore', 'run-1')
      stepResult(dir, 'switch', 'run-1', { observed_main_sha256: 'sha-a' })
      stepResult(dir, 'verify', 'run-1', { build_main_sha256: 'sha-a' })
      stepResult(dir, 'quit', 'run-1')
      mkdirSync(join(dir, 'upgrade'), { recursive: true })
      writeFileSync(join(dir, 'upgrade', 'conclusions.json'), '{}', { mode: 0o600 })

      const restarted = startUpgradeRun(dir, 'run-2', '2026-12-12T01:00:00Z')
      expect(restarted.previous_run_id).toBe('run-1')
      expect(restarted.archived.map((entry) => entry.to).sort()).toEqual([
        'quit/result.prev-run-1.json',
        'restore/result.prev-run-1.json',
        'switch/result.prev-run-1.json',
        'upgrade/conclusions.prev-run-1.json',
        'verify/result.prev-run-1.json',
      ])
      for (const step of ['restore', 'switch', 'verify', 'quit']) {
        expect(existsSync(join(dir, step, 'result.json'))).toBe(false)
        expect(existsSync(join(dir, step, `result.prev-run-1.json`))).toBe(true)
      }
      expect(requireUpgradeRunId(dir)).toBe('run-2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('run.json 缺失但旧 step 结果还在（旧格式证据目录）→ 重跑 restore 按 unknown 命名挪开', () => {
    const dir = newEvidenceDir()
    try {
      stepResult(dir, 'switch', 'legacy-id')
      const restarted = startUpgradeRun(dir, 'run-1', '2026-12-12T00:00:00Z')
      expect(restarted.previous_run_id).toBeNull()
      expect(restarted.archived.map((entry) => entry.to)).toEqual(['switch/result.prev-unknown.json'])
      expect(existsSync(join(dir, 'switch', 'result.json'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** 共享夹具（conclude 判定与链路测试都用）：正向 verify 读数按当前证据 schema 造。 */
const docOverride = { differs_from_old: true, matches_new_build: true, canvas_app_gone: true, passed: true, observed: '覆盖到位' }
const makeGoodHome = (): HomeMyAppsJudgment => ({
  passed: true,
  local_present: true,
  local_open_present: true,
  saved_present: true,
  saved_rows: [{ identity: 'uuid-a', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, identity_attr_present: true, badge_testids: ['home-myapp-badge-saved-uuid-a'] }],
  space_row: { status: 'selected', identity: 'uuid-a', open_testid: 'home-myapp-open-uuid-a', reason: 'SPACE_ROW_SELECTED: 行文字唯一命中会话空间应用标题' },
  space_open_present: true,
  identity_unique: true,
  local_title_seen: true,
  count_matches: true,
  observed: '两项都在，计数 2',
})
const makeGoodOpen = (over: Partial<AppOpenOutcome> = {}): AppOpenOutcome => ({
  passed: true,
  target_seen: true,
  new_target_seen: true,
  top_tab_active: true,
  pane_tab_active: false,
  error_toast: false,
  status: 'passed',
  code: null,
  ...over,
})
const makeGoodVerify = (over: Partial<UpgradeVerifyOutcome> = {}): UpgradeVerifyOutcome => ({
  ran: true,
  code: null,
  doc_override: docOverride,
  home_my_apps: makeGoodHome(),
  local_app_open: makeGoodOpen(),
  space_app_open: makeGoodOpen(),
  session_cards: { passed: true, local_inline: true, space_inline: true, placeholders: [], error_text_found: false, error_matches: [], observed: '两张都内嵌' },
  pane_open: { passed: true, tab_present: true, native_surface: true, canvas_target: true, canvas_url_tail: 'x', observed: '右栏就位' },
  prompts: { passed: true, migration_found: false, canvas_found: false, observed: '无提示' },
  ...over,
})
const makeGoodInputs = (over: Partial<UpgradeConcludeInputs> = {}): UpgradeConcludeInputs => ({
  restore: { ran: true, ok: true },
  switch: { ran: true, ok: true, relogin_required: false, landed_on: 'home' },
  verify: makeGoodVerify(),
  quit: { ran: true, ok: true },
  ...over,
})

describe('升级链路（restore→switch→verify→quit→conclude）的证据文件与 run_id 逻辑（不连实例）', () => {
  const newEvidenceDir = (): string => mkdtempSync(join(tmpdir(), 'upgrade-chain-test-'))
  const writeStepResult = (dir: string, step: string, value: unknown): void => {
    mkdirSync(join(dir, step), { recursive: true })
    writeFileSync(join(dir, step, 'result.json'), JSON.stringify(value), { mode: 0o600 })
  }
  /** 模拟 verify 的 result.json（正向数据，JSON 往返一遍证明普通 JSON 就够）。 */
  const verifyResultJson = (runId: string, sha: string): unknown => ({
    status: 'ok',
    run_id: runId,
    build_main_sha256: sha,
    scenarios: {
      APPSKILL_10: { doc_override: docOverride, docs_sync: { user_docs_total: 19, matched_new_build: 19, mismatched: [], user_only: [] } },
      APPNAME_07: {
        home_my_apps: makeGoodHome(),
        local_app_open: makeGoodOpen(),
        space_app_open: makeGoodOpen(),
        session_cards: { passed: true, local_inline: true, space_inline: true, placeholders: [], error_text_found: false, error_matches: [], observed: '两张都内嵌' },
        pane_open: { passed: true, tab_present: true, native_surface: true, canvas_target: true, canvas_url_tail: 'x', observed: '右栏就位' },
        prompts: { passed: true, migration_found: false, canvas_found: false, observed: '无提示' },
      },
    },
  })
  /** conclude 的对账输入（与 CLI 同一条路径：judgeRunIdentity + buildConcludeInputs）。 */
  const judgeFromFiles = (dir: string) => {
    const readJson = (path: string): Record<string, unknown> | null => {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
      } catch { return null }
    }
    const restoreRaw = readJson(join(dir, 'restore', 'result.json'))
    const switchRaw = readJson(join(dir, 'switch', 'result.json'))
    const verifyRaw = readJson(join(dir, 'verify', 'result.json'))
    const quitRaw = readJson(join(dir, 'quit', 'result.json'))
    const asString = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value : null
    const identity = judgeRunIdentity({
      restore_run_id: restoreRaw ? asString(restoreRaw.run_id) : null,
      switch_run_id: switchRaw ? asString(switchRaw.run_id) : null,
      verify_run_id: verifyRaw ? asString(verifyRaw.run_id) : null,
      quit_run_id: quitRaw ? asString(quitRaw.run_id) : undefined,
      switch_main_sha256: switchRaw ? asString(switchRaw.observed_main_sha256) : null,
      verify_main_sha256: verifyRaw ? asString(verifyRaw.build_main_sha256) : null,
      persisted_run_id: readUpgradeRunRecord(dir)?.run_id ?? null,
    })
    return { identity, inputs: buildConcludeInputs({ restore: restoreRaw, switch: switchRaw, verify: verifyRaw, quit: quitRaw }) }
  }

  test('一次运行跑完四步 → 对账一致、结论不再 RUN_IDENTITY_MISMATCH（正向数据 → 两场景 passed）', () => {
    const dir = newEvidenceDir()
    try {
      startUpgradeRun(dir, 'run-1', '2026-12-12T00:00:00Z')
      const runId = requireUpgradeRunId(dir) // restore 写完 run.json 后，restore 与后续步都用它
      expect(runId).toBe('run-1')
      writeStepResult(dir, 'restore', { status: 'ok', ok: true, restored: true, run_id: runId, baseline_fingerprint: { sha256: 'old', bytes: 1, canvas_app_occurrences: 0 } })
      writeStepResult(dir, 'switch', { status: 'ok', ok: true, run_id: requireUpgradeRunId(dir), observed_main_sha256: 'sha-a', relogin_required: false, landed_on: 'home', login_ok: null })
      writeStepResult(dir, 'verify', verifyResultJson(requireUpgradeRunId(dir), 'sha-a'))
      writeStepResult(dir, 'quit', { status: 'ok', ok: true, run_id: requireUpgradeRunId(dir) })

      const { identity, inputs } = judgeFromFiles(dir)
      expect(identity.consistent).toBe(true)
      expect(identity.problems).toEqual([])
      const judged = judgeUpgradeConclusions(inputs)
      expect(judged['APPNAME-07'].status).toBe('passed')
      expect(judged['APPSKILL-10'].status).toBe('passed')
      expect(judged['APPNAME-07'].observed).toContain('home_my_apps=过')
      expect(judged['APPNAME-07'].observed).toContain('space_app_open=过')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('缺 run.json：switch/verify/quit 一步都不会跑（RUN_NOT_STARTED），手工拼的四份结果 conclude 也拒收', () => {
    const dir = newEvidenceDir()
    try {
      // CLI 真实顺序：每个后续步先 requireUpgradeRunId，缺 run.json 在动实例之前就拒绝——
      // 所以这个目录里一步的结果都写不出来；conclude 同样在 run.json 门口就拒绝。
      expect(() => requireUpgradeRunId(dir)).toThrow(/RUN_NOT_STARTED|run\.json/)
      // 就算有人手工放了四份同 id 的结果（旧格式目录 / 手工拼装），run.json 不在，
      // requireUpgradeRunId（conclude 的第一道门）照样拒——不存在绕过持久化 id 的口子。
      writeStepResult(dir, 'restore', { status: 'ok', ok: true, run_id: 'r1' })
      writeStepResult(dir, 'switch', { status: 'ok', ok: true, run_id: 'r1', observed_main_sha256: 'sha-a' })
      writeStepResult(dir, 'verify', verifyResultJson('r1', 'sha-a'))
      writeStepResult(dir, 'quit', { status: 'ok', ok: true, run_id: 'r1' })
      expect(() => requireUpgradeRunId(dir)).toThrow(/RUN_NOT_STARTED|run\.json/)
      expect(readUpgradeRunRecord(dir)).toBeNull()
      // 纯函数层面的既定语义（judgeRunIdentity 的老调用方）：不给 persisted_run_id 时
      // 只做四步互相对账——但这在 CLI 里已经到不了 conclude。
      const legacy = judgeRunIdentity({
        restore_run_id: 'r1',
        switch_run_id: 'r1',
        verify_run_id: 'r1',
        quit_run_id: 'r1',
        switch_main_sha256: 'sha-a',
        verify_main_sha256: 'sha-a',
      })
      expect(legacy.consistent).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('中途重跑 restore：旧结果作废挪开；新运行证据不全 → conclude 拒绝（RUN_IDENTITY_MISMATCH / not_run），不 passed', () => {
    const dir = newEvidenceDir()
    try {
      startUpgradeRun(dir, 'run-1', '2026-12-12T00:00:00Z')
      writeStepResult(dir, 'restore', { status: 'ok', ok: true, run_id: 'run-1' })
      writeStepResult(dir, 'switch', { status: 'ok', ok: true, run_id: 'run-1', observed_main_sha256: 'sha-a' })
      writeStepResult(dir, 'verify', verifyResultJson('run-1', 'sha-a'))
      writeStepResult(dir, 'quit', { status: 'ok', ok: true, run_id: 'run-1' })
      // 重跑 restore：run-1 全部作废。
      startUpgradeRun(dir, 'run-2', '2026-12-12T01:00:00Z')
      expect(existsSync(join(dir, 'verify', 'result.json'))).toBe(false)
      // 新 restore 跑完（run-2），switch/verify 还没跑：
      writeStepResult(dir, 'restore', { status: 'ok', ok: true, run_id: requireUpgradeRunId(dir) })
      const { identity, inputs } = judgeFromFiles(dir)
      expect(identity.consistent).toBe(false)
      expect(identity.problems.join()).toContain('switch/result.json 缺 run_id')
      const judged = judgeUpgradeConclusions(inputs)
      expect(judged['APPNAME-07'].status).toBe('not_run')
      // 残留一份旧 switch/result.json（没挪走的假想情形）→ persisted 对账逐个点名。
      writeStepResult(dir, 'switch', { status: 'ok', ok: true, run_id: 'run-1', observed_main_sha256: 'sha-a' })
      const stale = judgeRunIdentity({
        restore_run_id: 'run-2',
        switch_run_id: 'run-1',
        verify_run_id: null,
        switch_main_sha256: 'sha-a',
        verify_main_sha256: null,
        persisted_run_id: 'run-2',
      })
      expect(stale.consistent).toBe(false)
      expect(stale.problems.join()).toContain('与 run.json 持久化的不一致')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ------------------------------------------------------------------ 备份保护（真实路径）

describe('备份保护（assertNotProtected，realpathLoose 真实路径比对）', () => {
  const makeLayout = (): { root: string; backup: string; sibling: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'upgrade-protect-test-'))
    const backup = join(dir, 'backup')
    const sibling = join(dir, 'working')
    mkdirSync(backup, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    return { root: dir, backup, sibling }
  }

  test('互不相干 → 放行', () => {
    const { root, backup, sibling } = makeLayout()
    try {
      expect(() => assertNotProtected(sibling, backup)).not.toThrow()
      expect(() => assertNotProtected(join(root, 'evidence'), backup)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('路径在备份里 / 备份在路径里 / 相等 → 都拒绝', () => {
    const { root, backup, sibling } = makeLayout()
    try {
      expect(() => assertNotProtected(join(backup, 'config'), backup)).toThrow()
      const nested = join(sibling, 'nested')
      mkdirSync(join(nested, 'backup'), { recursive: true })
      expect(() => assertNotProtected(nested, join(nested, 'backup'))).toThrow(/重叠/)
      expect(() => assertNotProtected(backup, backup)).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('软链写法算同一处（symlink 指向备份）→ 拒绝', () => {
    const { root, backup, sibling } = makeLayout()
    try {
      const alias = join(root, 'backup-alias')
      symlinkSync(backup, alias, 'dir')
      expect(() => assertNotProtected(alias, backup)).toThrow()
      expect(() => assertNotProtected(join(alias, 'config'), backup)).toThrow()
      expect(() => assertNotProtected(sibling, alias)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('不存在的路径按最近存在祖先解析：备份里还没建的子路径也拒', () => {
    const { root, backup, sibling } = makeLayout()
    try {
      expect(() => assertNotProtected(join(backup, 'not-yet', 'deep'), backup)).toThrow()
      expect(() => assertNotProtected(join(sibling, 'not-yet', 'deep'), backup)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ------------------------------------------------------------------ 所有权核对（决策表）

describe('所有权核对（assertSessionOwnership，注入探针）', () => {
  const session = { pid: 4242, marker: '/wk/instance-973/run/launch-wrapper.cjs' }

  test('pid 活着且命令行带本实例标记 → 放行', () => {
    expect(() => assertSessionOwnership(session, { alive: () => true, commandLine: () => `electron --remote-debugging-port=9293 ${session.marker}` })).not.toThrow()
  })

  test('pid 不在了 → SESSION_NOT_RUNNING', () => {
    expect(() => assertSessionOwnership(session, { alive: () => false, commandLine: () => session.marker })).toThrow(/SESSION_NOT_RUNNING|不在/)
  })

  test('活着但命令行不带标记（不是本旅程的实例）→ SESSION_NOT_OURS', () => {
    expect(() => assertSessionOwnership(session, { alive: () => true, commandLine: () => '/Applications/Other.app/Contents/MacOS/Other --flag' })).toThrow(/SESSION_NOT_OURS|标记/)
  })

  test('核对的是会话文件里的 marker 全文，不是后缀', () => {
    const shortMarkerSession = { pid: 5, marker: '/other/instance-908/run/launch-wrapper.cjs' }
    expect(() => assertSessionOwnership(shortMarkerSession, { alive: () => true, commandLine: () => `electron ${session.marker}` })).toThrow()
  })
})

// ------------------------------------------------------------------ session.json 校验（装包装 / 拉起之前）

describe('session.json 校验（readValidatedSessionFile）', () => {
  const newRoot = (): string => mkdtempSync(join(tmpdir(), 'upgrade-session-test-'))
  const writeSession = (dir: string, value: unknown): void => {
    mkdirSync(join(dir, 'run'), { recursive: true })
    writeFileSync(join(dir, 'session.json'), JSON.stringify(value), { mode: 0o600 })
  }

  test('marker 严格等于本实例包装入口、pid/port/ws 齐全 → 通过', () => {
    const dir = newRoot()
    try {
      writeSession(dir, { marker: upgradeMarker(dir), pid: 1, debug_port: 2, cdp_ws_url: 'ws://x' })
      const parsed = readValidatedSessionFile(dir)
      expect(parsed.pid).toBe(1)
      expect(parsed.debug_port).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('marker 不是本实例的包装入口 / 坏 JSON / 缺 cdp_ws_url → SESSION_CORRUPT', () => {
    const wrongMarker = newRoot()
    try {
      writeSession(wrongMarker, { marker: '/somewhere/else.cjs', pid: 1, debug_port: 2, cdp_ws_url: 'ws://x' })
      expect(() => readValidatedSessionFile(wrongMarker)).toThrow(/marker/)
    } finally {
      rmSync(wrongMarker, { recursive: true, force: true })
    }
    const badJson = newRoot()
    try {
      mkdirSync(join(badJson, 'run'), { recursive: true })
      writeFileSync(join(badJson, 'session.json'), '{not json', { mode: 0o600 })
      expect(() => readValidatedSessionFile(badJson)).toThrow(/JSON/)
    } finally {
      rmSync(badJson, { recursive: true, force: true })
    }
    const missingWs = newRoot()
    try {
      writeSession(missingWs, { marker: upgradeMarker(missingWs), pid: 1, debug_port: 2 })
      expect(() => readValidatedSessionFile(missingWs)).toThrow(/cdp_ws_url/)
    } finally {
      rmSync(missingWs, { recursive: true, force: true })
    }
  })
})

// ------------------------------------------------------------------ conclude-upgrade 判定

describe('conclude-upgrade 判定（judgeUpgradeConclusions / buildConclusionsOutput）', () => {
  test('全部正向 → 两个场景都 passed，observed 带每个子判定状态；重登事实单列不混进结论', () => {
    const judged = judgeUpgradeConclusions(makeGoodInputs())
    expect(judged['APPNAME-07'].status).toBe('passed')
    expect(judged['APPSKILL-10'].status).toBe('passed')
    expect(judged['APPNAME-07'].observed).toContain('home_my_apps=过')
    expect(judged['APPNAME-07'].observed).toContain('local_app_open=过')
    expect(judged['APPNAME-07'].observed).toContain('space_app_open=过')
    expect(judged['APPSKILL-10'].observed).toContain('doc_override=过')
    const output = buildConclusionsOutput(
      { ...makeGoodInputs(), switch: { ran: true, ok: true, relogin_required: true, landed_on: 'login', login_ok: true } },
      '2026-12-12T00:00:00Z',
    )
    expect(output.conclusions['APPNAME-07'].status).toBe('passed')
    expect(output.upgrade_side_facts.relogin_required).toBe(true)
    expect(output.upgrade_side_facts.notes.join()).toContain('重新登录')
  })

  test('restore 没跑成 → not_run（restore.ok 是门槛的一部分）', () => {
    const failedRestore = judgeUpgradeConclusions({ ...makeGoodInputs(), restore: { ran: true, ok: false, code: 'RESTORE_MISMATCH' } })
    expect(failedRestore['APPNAME-07'].status).toBe('not_run')
    expect(failedRestore['APPNAME-07'].observed).toContain('restore')
    expect(failedRestore['APPSKILL-10'].status).toBe('not_run')
    const notRun = judgeUpgradeConclusions({ ...makeGoodInputs(), restore: { ran: false, code: 'RESTORE_NOT_RUN' } })
    expect(notRun['APPNAME-07'].status).toBe('not_run')
  })

  test('前置步骤没跑 / switch 失败 / verify 缺 → not_run 且写明原因', () => {
    expect(judgeUpgradeConclusions({})['APPNAME-07'].status).toBe('not_run')
    const switchFailed = judgeUpgradeConclusions({ ...makeGoodInputs(), switch: { ran: true, ok: false, code: 'DEBUG_PORT_TIMEOUT' } })
    expect(switchFailed['APPNAME-07'].status).toBe('not_run')
    expect(switchFailed['APPNAME-07'].observed).toContain('DEBUG_PORT_TIMEOUT')
    expect(switchFailed['APPSKILL-10'].status).toBe('not_run')
    const verifyErrored = judgeUpgradeConclusions({ ...makeGoodInputs(), verify: { ...makeGoodVerify(), ran: false, code: 'CDP_CONNECT_FAILED' } })
    expect(verifyErrored['APPSKILL-10'].status).toBe('not_run')
    expect(verifyErrored['APPSKILL-10'].observed).toContain('CDP_CONNECT_FAILED')
  })

  test('结论的强制项：删掉 local_app_open / space_app_open / prompts 任一 → not_run 并点名缺项', () => {
    const noLocal = judgeUpgradeConclusions({ ...makeGoodInputs(), verify: { ...makeGoodVerify(), local_app_open: undefined } })
    expect(noLocal['APPNAME-07'].status).toBe('not_run')
    expect(noLocal['APPNAME-07'].observed).toContain('local_app_open')
    const noSpace = judgeUpgradeConclusions({ ...makeGoodInputs(), verify: { ...makeGoodVerify(), space_app_open: undefined } })
    expect(noSpace['APPNAME-07'].status).toBe('not_run')
    expect(noSpace['APPNAME-07'].observed).toContain('space_app_open')
    const noPrompts = judgeUpgradeConclusions({ ...makeGoodInputs(), verify: { ...makeGoodVerify(), prompts: undefined } })
    expect(noPrompts['APPNAME-07'].status).toBe('not_run')
    expect(noPrompts['APPNAME-07'].observed).toContain('prompts')
  })

  test('U4：子判定记 not_run（空间行无法消歧 / 构建不带页签标识）→ APPNAME-07 not_run，不判 failed', () => {
    const ambiguous = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: { ...makeGoodVerify(), space_app_open: makeGoodOpen({ passed: false, status: 'not_run', code: 'SPACE_ROW_AMBIGUOUS', target_seen: false, new_target_seen: false, top_tab_active: false }) },
    })
    expect(ambiguous['APPNAME-07'].status).toBe('not_run')
    expect(ambiguous['APPNAME-07'].observed).toContain('space_app_open=未跑')
    expect(ambiguous['APPNAME-07'].observed).toContain('SPACE_ROW_AMBIGUOUS')
    const noStrip = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: { ...makeGoodVerify(), local_app_open: makeGoodOpen({ passed: false, status: 'not_run', code: 'TOPBAR_TAB_STRIP_NOT_READABLE' }) },
    })
    expect(noStrip['APPNAME-07'].status).toBe('not_run')
    expect(noStrip['APPNAME-07'].observed).toContain('TOPBAR_TAB_STRIP_NOT_READABLE')
    // 两个打开步都 not_run → 仍 not_run（没有失败项就不判 failed）。
    const both = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: {
        ...makeGoodVerify(),
        local_app_open: makeGoodOpen({ passed: false, status: 'not_run', code: 'TOPBAR_TAB_STRIP_NOT_READABLE' }),
        space_app_open: makeGoodOpen({ passed: false, status: 'not_run', code: 'SPACE_ROW_AMBIGUOUS' }),
      },
    })
    expect(both['APPNAME-07'].status).toBe('not_run')
    expect(both['APPNAME-07'].observed).toContain('未跑/缺证据：local_app_open、space_app_open')
  })

  test('U4：not_run 与明确不过并存 → failed（明确失败优先），未跑项写进 observed', () => {
    const mixed = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: {
        ...makeGoodVerify(),
        pane_open: { passed: false, tab_present: false, native_surface: false, canvas_target: false, canvas_url_tail: null, observed: '右栏没起来' },
        space_app_open: makeGoodOpen({ passed: false, status: 'not_run', code: 'SPACE_ROW_AMBIGUOUS' }),
      },
    })
    expect(mixed['APPNAME-07'].status).toBe('failed')
    expect(mixed['APPNAME-07'].observed).toContain('不过项：pane_open')
    expect(mixed['APPNAME-07'].observed).toContain('space_app_open')
  })

  test('一部分明确不过、另一部分缺证据 → failed（不是 not_run），缺项写进 observed', () => {
    const mixed = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: { ...makeGoodVerify(), pane_open: { ...makeGoodVerify().pane_open!, passed: false, observed: '右栏没起来' }, prompts: undefined },
    })
    expect(mixed['APPNAME-07'].status).toBe('failed')
    expect(mixed['APPNAME-07'].observed).toContain('pane_open')
    expect(mixed['APPNAME-07'].observed).toContain('prompts')
  })

  test('证据缺项（无失败项）→ not_run；正向证据下的不符 → failed；旧证据没有 status 字段按 passed 推导', () => {
    const partial = judgeUpgradeConclusions({ ...makeGoodInputs(), verify: { ...makeGoodVerify(), pane_open: undefined } })
    expect(partial['APPNAME-07'].status).toBe('not_run')
    expect(partial['APPNAME-07'].observed).toContain('pane_open')
    expect(partial['APPSKILL-10'].status).toBe('passed') // 文档判定不受影响
    const docFailed = judgeUpgradeConclusions({ ...makeGoodInputs(), verify: { ...makeGoodVerify(), doc_override: { ...docOverride, passed: false, matches_new_build: false, observed: '内容不对' } } })
    expect(docFailed['APPSKILL-10'].status).toBe('failed')
    expect(docFailed['APPSKILL-10'].observed).toContain('doc_override=不过')
    const homeFailed = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: { ...makeGoodVerify(), home_my_apps: { ...makeGoodHome(), passed: false, local_present: false, local_open_present: false, saved_present: false, space_open_present: null, identity_unique: false, local_title_seen: false, count_matches: false, observed: '本机项缺失' } },
    })
    expect(homeFailed['APPNAME-07'].status).toBe('failed')
    expect(homeFailed['APPNAME-07'].observed).toContain('本机项缺失')
    // 旧证据没有 status 字段：passed=true 推导为过（向后兼容，历史 result.json 还能 conclude）。
    const legacy = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: { ...makeGoodVerify(), space_app_open: { passed: true, target_seen: true, new_target_seen: true, error_toast: false, code: null } },
    })
    expect(legacy['APPNAME-07'].status).toBe('passed')
    const legacyFailed = judgeUpgradeConclusions({
      ...makeGoodInputs(),
      verify: { ...makeGoodVerify(), space_app_open: { passed: false, target_seen: false, new_target_seen: false, error_toast: false, code: 'SPACE_APP_OPEN_FAILED' } },
    })
    expect(legacyFailed['APPNAME-07'].status).toBe('failed')
    expect(legacyFailed['APPNAME-07'].observed).toContain('space_app_open')
  })

  test('buildConcludeInputs：缺文件 → NOT_RUN 码；restore 兼容 restored:true；run.json 对账不在其内', () => {
    const inputs = buildConcludeInputs({ restore: null, switch: null, verify: null, quit: null })
    expect(inputs.restore).toEqual({ ran: false, code: 'RESTORE_NOT_RUN' })
    expect(inputs.switch).toEqual({ ran: false, code: 'SWITCH_NOT_RUN' })
    expect(inputs.verify).toEqual({ ran: false, code: 'VERIFY_NOT_RUN' })
    expect(inputs.quit).toEqual({ ran: false, code: 'QUIT_NOT_RUN' })
    expect(judgeUpgradeConclusions(inputs)['APPNAME-07'].status).toBe('not_run')
    const restoredOnly = buildConcludeInputs({ restore: { ok: null, restored: true }, switch: null, verify: null, quit: null })
    expect(restoredOnly.restore).toEqual({ ran: true, ok: true, code: null })
    const verifyError = buildConcludeInputs({
      restore: { ok: true },
      switch: { ok: true, relogin_required: true, landed_on: 'login' },
      verify: { status: 'error', error_code: 'VERIFY_STEP_FAILED', scenarios: {} },
      quit: { ok: false, code: 'QUIT_FAILED' },
    })
    expect(verifyError.verify).toMatchObject({ ran: false, code: 'VERIFY_STEP_FAILED' })
    expect(verifyError.switch).toMatchObject({ ran: true, ok: true, relogin_required: true, landed_on: 'login' })
    expect(verifyError.quit).toEqual({ ran: true, ok: false, code: 'QUIT_FAILED' })
  })

  test('side facts 如实映射 switch / quit / docs_sync（不掺进通过判定）', () => {
    const output = buildConclusionsOutput({
      ...makeGoodInputs(),
      switch: { ran: true, ok: true, relogin_required: true, landed_on: 'login', login_ok: true },
      verify: { ...makeGoodVerify(), docs_sync: { user_docs_total: 19, matched_new_build: 18, mismatched: [], user_only: [] } },
      quit: { ran: true, ok: false, code: 'QUIT_FAILED' },
    }, '2026-12-12T00:00:00Z')
    expect(output.upgrade_side_facts.quit_ok).toBe(false)
    expect(output.upgrade_side_facts.landed_on_after_upgrade).toBe('login')
    expect(output.upgrade_side_facts.relogin_ok).toBe(true)
    expect(output.upgrade_side_facts.notes.join()).toContain('18 个与新构建自带文档一致')
    // 重登成功不改变结论：APPNAME-07 仍由 verify 证据决定。
    expect(output.conclusions['APPNAME-07'].status).toBe('passed')
  })
})

// ------------------------------------------------------------------ 包装配置与安装、端口提取、路径助手

describe('包装配置 / 安装 / DevTools 端口提取 / 路径助手', () => {
  test('buildWrapperConfig：键与新版实例一致，后几项指回工作副本原位置', () => {
    const config = buildWrapperConfig('/wk/instance-973', '/build/apps/electron/dist/main.cjs', 'deadbeef')
    expect(config.wrapper_self).toBe('/wk/instance-973/run/launch-wrapper.cjs')
    expect(config.main_bundle).toBe('/build/apps/electron/dist/main.cjs')
    expect(config.main_sha256).toBe('deadbeef')
    expect(config.user_data_dir).toBe('/wk/instance-973/user-data')
    expect(config.logs_dir).toBe('/wk/instance-973/logs')
    expect(config.registrations_file).toBe('/wk/instance-973/run/protocol-registrations-blocked.json')
    expect(config.diag_file).toBe('/wk/instance-973/run/wrapper-diag.json')
    expect(config.dialog_answer_file).toBe('/wk/instance-973/run/open-dialog-answer.json')
    expect(config.dialog_calls_file).toBe('/wk/instance-973/run/open-dialog-calls.jsonl')
  })

  test('installWrapper：模板内容落到 wrapper_self，配置成 JSON，两个文件都 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'upgrade-lib-test-'))
    try {
      const runDir = join(dir, 'run')
      mkdirSync(runDir, { recursive: true })
      const template = join(dir, 'template.cjs')
      writeFileSync(template, "'use strict'; console.log('wrapper')\n")
      const config = buildWrapperConfig(dir, '/build/main.cjs', 'a'.repeat(64))
      installWrapper(dir, template, config)
      expect(readFileSync(config.wrapper_self, 'utf8')).toBe("'use strict'; console.log('wrapper')\n")
      const configFile = join(dir, 'run', 'wrapper-config.json')
      const parsed = JSON.parse(readFileSync(configFile, 'utf8')) as { wrapper_self: string; main_bundle: string }
      expect(parsed.wrapper_self).toBe(config.wrapper_self)
      expect(parsed.main_bundle).toBe('/build/main.cjs')
      expect(statSync(config.wrapper_self).mode & 0o777).toBe(0o600)
      expect(statSync(configFile).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('extractDevToolsPortFromLog：只看 startOffset 之后，取到的端口要与请求一致（复用 launch.ts 导出）', () => {
    const before = '旧的一次启动日志 DevTools listening on ws://127.0.0.1:11111/\n'
    const after = `其他输出\nDevTools listening on ws://127.0.0.1:22345/\n`
    const buffer = Buffer.from(before + after, 'utf8')
    const offset = Buffer.byteLength(before, 'utf8')
    expect(extractDevToolsPortFromLog(buffer, offset)).toBe(22345)
    expect(extractDevToolsPortFromLog(buffer, 0)).toBe(11111)
    expect(extractDevToolsPortFromLog(Buffer.from('nothing here'), 0)).toBeNull()
    // 与 launch.ts 导出的 resolveInstanceDir 同一条推导：给 --instance-root 时都是 <root>/instance-<N>。
    expect(upgradeInstanceDir(973, '/tmp/any-acceptance-root')).toBe(resolveInstanceDir('(unused)', 973, '/tmp/any-acceptance-root'))
    expect(upgradeMarker('/wk/instance-973')).toBe('/wk/instance-973/run/launch-wrapper.cjs')
  })
})
