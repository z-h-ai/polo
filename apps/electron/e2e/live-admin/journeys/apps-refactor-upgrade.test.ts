// apps-refactor-upgrade 旅程的纯函数/决策表单测（不起客户端、不出网、不连任何实例）。
// 覆盖：文档指纹与 "canvas app" 计数、覆盖判定、文档同步比对、首页「我的应用」判定
// （按 data-identity-key 钉住空间行）、会话卡片判定（作用域过滤 + 卡片自身错误文字）、
// 「打开」点击判定（基线/新目标/页签激活/错误 toast）、guest 健康判定、右栏页签与画布
// 目标判定、提示快照判定（空读数不判过）、run_id / sha 混批拒绝、conclude-upgrade 判定
// （四档结论、restore 门槛、缺项与失败分账、重登事实单列）、备份保护（真实路径）、
// 所有权核对（注入探针的决策表）、session.json 校验、稳定轮询、包装配置与安装（0600）、
// DevTools 端口提取、实例目录推导与 launch.ts 同源。
// 运行：bun test apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.test.ts
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveInstanceDir } from '../launch.ts'
import {
  UPGRADE_DEFAULTS,
  assertNotProtected,
  assertSessionOwnership,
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
  readValidatedSessionFile,
  savedCards,
  scopeInlineCards,
  sha256Text,
  upgradeInstanceDir,
  upgradeMarker,
  waitForStableRead,
  type DocsFingerprint,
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

describe('首页「我的应用」判定（judgeHomeMyApps，按 data-identity-key 钉住空间行）', () => {
  // 形状照候选构建实测（HomePage.tsx）：空间保存行卡片 data-identity-key、saved 徽标尾段、
  // 打开按钮尾段都在同一个 member-app id 上；本机项 testid 内嵌 gen-ui-app-<appId>。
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

  test('本机项在、打开按钮在、空间行按 identity 钉住、打开按钮在、计数一致 → passed', () => {
    const judgment = judgeHomeMyApps(goodReading, APPS)
    expect(judgment.passed).toBe(true)
    expect(judgment.local_present).toBe(true)
    expect(judgment.local_open_present).toBe(true)
    expect(judgment.saved_present).toBe(true)
    expect(judgment.space_identity).toBe('uuid-a')
    expect(judgment.space_open_present).toBe(true)
    expect(judgment.identity_unique).toBe(true)
    expect(judgment.local_title_seen).toBe(true)
    expect(judgment.count_matches).toBe(true)
  })

  test('本机项 testid 不含 appId / 打开按钮缺 / 空间行标题不符 / 计数不符 / 分区不在 → 都不过', () => {
    const noLocal = judgeHomeMyApps({ ...goodReading, local_entry_testids: [], local_open_testids: [] }, APPS)
    expect(noLocal.passed).toBe(false)
    expect(noLocal.local_present).toBe(false)
    const noOpen = judgeHomeMyApps({ ...goodReading, local_open_testids: [] }, APPS)
    expect(noOpen.passed).toBe(false)
    expect(noOpen.local_open_present).toBe(false)
    const wrongTitle = judgeHomeMyApps({ ...goodReading, cards: [{ identity: 'uuid-a', title: '别的应用', badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false }] }, APPS)
    expect(wrongTitle.passed).toBe(false)
    expect(wrongTitle.saved_present).toBe(false)
    const wrongCount = judgeHomeMyApps({ ...goodReading, count_badge: '5' }, APPS)
    expect(wrongCount.passed).toBe(false)
    expect(wrongCount.count_matches).toBe(false)
    const noSection = judgeHomeMyApps({ ...goodReading, section_present: false }, APPS)
    expect(noSection.passed).toBe(false)
  })

  test('空间行的「打开」按钮缺（home-myapp-open-<identity>）→ 不过；钉住结果就是 identity，不靠标题定位', () => {
    const noSpaceOpen = judgeHomeMyApps({ ...goodReading, space_open_testids: [] }, APPS)
    expect(noSpaceOpen.passed).toBe(false)
    expect(noSpaceOpen.space_open_present).toBe(false)
    const otherOpen = judgeHomeMyApps({ ...goodReading, space_open_testids: ['home-myapp-open-uuid-other'] }, APPS)
    expect(otherOpen.passed).toBe(false)
    // 标题只用于确认「是哪个应用」；点开用的 identity 与标题出现与否无关。
    const judgment = judgeHomeMyApps(goodReading, APPS)
    expect(judgment.space_identity).toBe('uuid-a')
  })

  test('徽标尾段 ≠ data-identity-key 的保存行不认（自洽检查）', () => {
    const mismatch = judgeHomeMyApps({
      ...goodReading,
      cards: [{ identity: 'uuid-a', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-b'], has_local_marker: false }],
      saved_badge_testids: ['home-myapp-badge-saved-uuid-b'],
    }, APPS)
    expect(mismatch.saved_present).toBe(false)
    expect(mismatch.space_identity).toBeNull()
    expect(mismatch.passed).toBe(false)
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

  test('两张自洽保存行都匹配已知标题 → 钉不住（恰好一条才认）→ 不过', () => {
    const ambiguous = judgeHomeMyApps({
      ...goodReading,
      count_badge: '3',
      space_open_testids: ['home-myapp-open-uuid-a', 'home-myapp-open-uuid-c'],
      cards: [
        { identity: 'uuid-a', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false },
        { identity: 'uuid-c', title: `已保存到空间 未发布 ${APPS.spaceTitle} 二号`, badge_testids: ['home-myapp-badge-saved-uuid-c'], has_local_marker: false },
      ],
      saved_badge_testids: ['home-myapp-badge-saved-uuid-a', 'home-myapp-badge-saved-uuid-c'],
    }, APPS)
    expect(ambiguous.space_identity).toBeNull()
    expect(ambiguous.saved_present).toBe(false)
    expect(ambiguous.passed).toBe(false)
  })

  test('本机项标题没出现在分区正文（localTitleSeen）→ 不过（决策 14：它参与 passed）', () => {
    const noTitle = judgeHomeMyApps({ ...goodReading, section_text: `已保存到空间 未发布 ${APPS.spaceTitle} 打开` }, APPS)
    expect(noTitle.local_title_seen).toBe(false)
    expect(noTitle.passed).toBe(false)
  })

  test('localCardTestids 排除 open/remove 按钮变体；savedCards 只收带 saved 徽标的卡片', () => {
    expect(localCardTestids(goodReading)).toEqual([`home-myapp-local-gen-ui-app-${APPS.local}`])
    expect(savedCards(goodReading).map((card) => card.identity)).toEqual(['uuid-a'])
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

// ------------------------------------------------------------------ 「打开」点击判定

describe('「打开」点击判定（judgeAppOpen）：基线对照 + 新目标/页签激活 + 错误 toast', () => {
  const appUrl = `file:///x/genui-apps/${APPS.local}/index.html?poloSession=${SESSION_ID}`
  const mainUrl = 'file:///app/renderer/index.html'
  const t = (type: string, url: string, id: string) => ({ type, url, target_id: id })
  const cleanDom = { active_tab_title_hit: false, visible_webview_hit: false }

  test('点击后出现该应用的新目标 → passed（新 targetId 不在基线里）', () => {
    const before = [t('page', mainUrl, 'main')]
    const after = [t('page', mainUrl, 'main'), t('webview', appUrl, 'guest-new')]
    const judgment = judgeAppOpen(before, after, { appId: APPS.local, title: APPS.localTitle }, cleanDom, [])
    expect(judgment.passed).toBe(true)
    expect(judgment.new_target_seen).toBe(true)
    expect(judgment.matched_url_tail).toBe(appUrl.slice(-120))
  })

  test('点击前就有同应用 guest、点击后没有新目标、页签也没激活 → 不过（不能躺在旧 guest 上）', () => {
    const before = [t('page', mainUrl, 'main'), t('webview', appUrl, 'guest-old')]
    const after = [t('page', mainUrl, 'main'), t('webview', appUrl, 'guest-old')]
    const judgment = judgeAppOpen(before, after, { appId: APPS.local, title: APPS.localTitle }, cleanDom, [])
    expect(judgment.passed).toBe(false)
    expect(judgment.new_target_seen).toBe(false)
    expect(judgment.active_app_tab).toBe(false)
  })

  test('页签激活 + 可见 webview 命中 → 兜底也算过', () => {
    const before = [t('page', mainUrl, 'main')]
    const after = [t('page', mainUrl, 'main')]
    const dom = { active_tab_title_hit: true, visible_webview_hit: true }
    const judgment = judgeAppOpen(before, after, { appId: APPS.local, title: APPS.localTitle }, dom, [])
    expect(judgment.passed).toBe(true)
    expect(judgment.active_app_tab).toBe(true)
  })

  test('页签命中但 webview 不可见 → 兜底不成立 → 不过', () => {
    const dom = { active_tab_title_hit: true, visible_webview_hit: false }
    const judgment = judgeAppOpen([t('page', mainUrl, 'main')], [t('page', mainUrl, 'main')], { appId: APPS.local, title: APPS.localTitle }, dom, [])
    expect(judgment.passed).toBe(false)
  })

  test('错误 toast（data-type=error 或错误文案）→ 不过；良性 toast 不影响', () => {
    const before = [t('page', mainUrl, 'main')]
    const after = [t('page', mainUrl, 'main'), t('webview', appUrl, 'guest-new')]
    const byType = judgeAppOpen(before, after, { appId: APPS.local, title: APPS.localTitle }, cleanDom, [{ type: 'error', text: '打开失败' }])
    expect(byType.passed).toBe(false)
    expect(byType.error_toast).toBe(true)
    const byText = judgeAppOpen(before, after, { appId: APPS.local, title: APPS.localTitle }, cleanDom, [{ type: null, text: '此应用无法加载' }])
    expect(byText.passed).toBe(false)
    const benign = judgeAppOpen(before, after, { appId: APPS.local, title: APPS.localTitle }, cleanDom, [{ type: 'success', text: '已完成' }])
    expect(benign.passed).toBe(true)
    expect(benign.error_toast).toBe(false)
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
  const docOverride = { differs_from_old: true, matches_new_build: true, canvas_app_gone: true, passed: true, observed: '覆盖到位' }
  const goodVerify: UpgradeVerifyOutcome = {
    ran: true,
    code: null,
    doc_override: docOverride,
    home_my_apps: { passed: true, local_present: true, local_open_present: true, saved_present: true, space_identity: 'uuid-a', space_open_present: true, identity_unique: true, local_title_seen: true, count_matches: true, observed: '两项都在，计数 2' },
    local_app_open: { passed: true, target_seen: true, new_target_seen: true, active_app_tab: false, error_toast: false, code: null },
    space_app_open: { passed: true, target_seen: true, new_target_seen: true, active_app_tab: false, error_toast: false, code: null },
    session_cards: { passed: true, local_inline: true, space_inline: true, placeholders: [], error_text_found: false, error_matches: [], observed: '两张都内嵌' },
    pane_open: { passed: true, tab_present: true, native_surface: true, canvas_target: true, canvas_url_tail: 'x', observed: '右栏就位' },
    prompts: { passed: true, migration_found: false, canvas_found: false, observed: '无提示' },
  }
  const goodInputs: UpgradeConcludeInputs = {
    restore: { ran: true, ok: true },
    switch: { ran: true, ok: true, relogin_required: false, landed_on: 'home' },
    verify: goodVerify,
    quit: { ran: true, ok: true },
  }

  test('全部正向 → 两个场景都 passed；重登事实单列不混进结论', () => {
    const judged = judgeUpgradeConclusions(goodInputs)
    expect(judged['APPNAME-07'].status).toBe('passed')
    expect(judged['APPSKILL-10'].status).toBe('passed')
    const output = buildConclusionsOutput({ ...goodInputs, switch: { ran: true, ok: true, relogin_required: true, landed_on: 'login', login_ok: true } }, '2026-12-12T00:00:00Z')
    expect(output.conclusions['APPNAME-07'].status).toBe('passed')
    expect(output.upgrade_side_facts.relogin_required).toBe(true)
    expect(output.upgrade_side_facts.notes.join()).toContain('重新登录')
  })

  test('restore 没跑成 → not_run（restore.ok 是门槛的一部分）', () => {
    const failedRestore = judgeUpgradeConclusions({ ...goodInputs, restore: { ran: true, ok: false, code: 'RESTORE_MISMATCH' } })
    expect(failedRestore['APPNAME-07'].status).toBe('not_run')
    expect(failedRestore['APPNAME-07'].observed).toContain('restore')
    expect(failedRestore['APPSKILL-10'].status).toBe('not_run')
    const notRun = judgeUpgradeConclusions({ ...goodInputs, restore: { ran: false, code: 'RESTORE_NOT_RUN' } })
    expect(notRun['APPNAME-07'].status).toBe('not_run')
  })

  test('前置步骤没跑 / switch 失败 / verify 缺 → not_run 且写明原因', () => {
    expect(judgeUpgradeConclusions({})['APPNAME-07'].status).toBe('not_run')
    const switchFailed = judgeUpgradeConclusions({ ...goodInputs, switch: { ran: true, ok: false, code: 'DEBUG_PORT_TIMEOUT' } })
    expect(switchFailed['APPNAME-07'].status).toBe('not_run')
    expect(switchFailed['APPNAME-07'].observed).toContain('DEBUG_PORT_TIMEOUT')
    expect(switchFailed['APPSKILL-10'].status).toBe('not_run')
    const verifyErrored = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, ran: false, code: 'CDP_CONNECT_FAILED' } })
    expect(verifyErrored['APPSKILL-10'].status).toBe('not_run')
    expect(verifyErrored['APPSKILL-10'].observed).toContain('CDP_CONNECT_FAILED')
  })

  test('结论的强制项：删掉 local_app_open / space_app_open / prompts 任一 → not_run 并点名缺项', () => {
    const noLocal = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, local_app_open: undefined } })
    expect(noLocal['APPNAME-07'].status).toBe('not_run')
    expect(noLocal['APPNAME-07'].observed).toContain('local_app_open')
    const noSpace = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, space_app_open: undefined } })
    expect(noSpace['APPNAME-07'].status).toBe('not_run')
    expect(noSpace['APPNAME-07'].observed).toContain('space_app_open')
    const noPrompts = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, prompts: undefined } })
    expect(noPrompts['APPNAME-07'].status).toBe('not_run')
    expect(noPrompts['APPNAME-07'].observed).toContain('prompts')
  })

  test('一部分明确不过、另一部分缺证据 → failed（不是 not_run），缺项写进 observed', () => {
    const mixed = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, pane_open: { ...goodVerify.pane_open!, passed: false, observed: '右栏没起来' }, prompts: undefined } })
    expect(mixed['APPNAME-07'].status).toBe('failed')
    expect(mixed['APPNAME-07'].observed).toContain('pane_open')
    expect(mixed['APPNAME-07'].observed).toContain('prompts')
  })

  test('证据缺项（无失败项）→ not_run；正向证据下的不符 → failed', () => {
    const partial = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, pane_open: undefined } })
    expect(partial['APPNAME-07'].status).toBe('not_run')
    expect(partial['APPNAME-07'].observed).toContain('pane_open')
    expect(partial['APPSKILL-10'].status).toBe('passed') // 文档判定不受影响
    const docFailed = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, doc_override: { ...docOverride, passed: false, matches_new_build: false, observed: '内容不对' } } })
    expect(docFailed['APPSKILL-10'].status).toBe('failed')
    const homeFailed = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, home_my_apps: { passed: false, local_present: false, local_open_present: false, saved_present: false, space_identity: null, space_open_present: false, identity_unique: false, local_title_seen: false, count_matches: false, observed: '本机项缺失' } } })
    expect(homeFailed['APPNAME-07'].status).toBe('failed')
    expect(homeFailed['APPNAME-07'].observed).toContain('本机项缺失')
    const spaceFailed = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, space_app_open: { ...goodVerify.space_app_open!, passed: false, code: 'SPACE_APP_OPEN_FAILED' } } })
    expect(spaceFailed['APPNAME-07'].status).toBe('failed')
    expect(spaceFailed['APPNAME-07'].observed).toContain('space_app_open')
  })

  test('side facts 如实映射 switch / quit / docs_sync（不掺进通过判定）', () => {
    const output = buildConclusionsOutput({
      ...goodInputs,
      switch: { ran: true, ok: true, relogin_required: true, landed_on: 'login', login_ok: true },
      verify: { ...goodVerify, docs_sync: { user_docs_total: 19, matched_new_build: 18, mismatched: [], user_only: [] } },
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
