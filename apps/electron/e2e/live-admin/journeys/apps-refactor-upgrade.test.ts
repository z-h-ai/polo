// apps-refactor-upgrade 旅程的纯函数单测（不起客户端、不出网）。
// 覆盖：文档指纹与 "canvas app" 计数、覆盖判定、文档同步比对、首页「我的应用」判定、
// 会话卡片判定、右栏页签与画布目标判定、提示快照判定、conclude-upgrade 判定
// （四档结论、重登事实单列）、包装配置与安装（0600）、DevTools 端口提取。
// 运行：bun test apps/electron/e2e/live-admin/journeys/apps-refactor-upgrade.test.ts
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  UPGRADE_DEFAULTS,
  buildConclusionsOutput,
  buildWrapperConfig,
  compareDocsDirs,
  countOccurrences,
  docsFingerprint,
  extractDevToolsPortFromLog,
  installWrapper,
  judgeDocOverride,
  judgeHomeMyApps,
  judgePaneOpen,
  judgePromptReadings,
  judgeSessionCards,
  judgeUpgradeConclusions,
  localCardTestids,
  savedCards,
  sha256Text,
  upgradeInstanceDir,
  upgradeMarker,
  type DocsFingerprint,
  type HomeMyAppsReading,
  type PromptReading,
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
    expect(docsFingerprint('hello').sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  })

  test('sha256Text 与 docsFingerprint 一致', () => {
    expect(sha256Text('hello')).toBe(docsFingerprint('hello').sha256)
  })

  test('judgeDocOverride：三条都要成立才算过', () => {
    const oldFp: DocsFingerprint = { sha256: 'old', bytes: 26322, canvas_app_occurrences: 4 }
    const newFp: DocsFingerprint = { sha256: 'new', bytes: 26124, canvas_app_occurrences: 0 }
    expect(judgeDocOverride(newFp, newFp, oldFp).passed).toBe(true)
    // 还是旧版（没被覆盖）。
    const unchanged = judgeDocOverride(oldFp, newFp, oldFp)
    expect(unchanged.passed).toBe(false)
    expect(unchanged.differs_from_old).toBe(false)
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

describe('首页「我的应用」判定（judgeHomeMyApps，按实测 DOM 形状）', () => {
  // 形状照 2026-12-12 候选构建实测：本机项 testid 内嵌 gen-ui-app-<appId>（还有 remove 变体），
  // 空间徽标内嵌空间条目 uuid，卡片标题对号。
  const goodReading: HomeMyAppsReading = {
    section_present: true,
    count_badge: '2',
    local_entry_testids: [`home-myapp-local-gen-ui-app-${APPS.local}`, `home-myapp-local-remove-gen-ui-app-${APPS.local}`],
    local_open_testids: [`home-myapp-local-open-gen-ui-app-${APPS.local}`],
    cards: [
      { identity: 'uuid-a', title: `已保存到空间 未发布 ${APPS.spaceTitle}`, badge_testids: ['home-myapp-badge-saved-uuid-a'], has_local_marker: false },
    ],
    saved_badge_testids: ['home-myapp-badge-saved-uuid-a'],
    section_text: `仅本机 ${APPS.localTitle} 移除 打开  已保存到空间 未发布 ${APPS.spaceTitle}`,
  }

  test('本机项在、打开按钮在、空间保存卡在、计数=卡数和 → passed', () => {
    const judgment = judgeHomeMyApps(goodReading, APPS)
    expect(judgment.passed).toBe(true)
    expect(judgment.local_present).toBe(true)
    expect(judgment.local_open_present).toBe(true)
    expect(judgment.saved_present).toBe(true)
    expect(judgment.count_matches).toBe(true)
    expect(judgment.observed).toContain(APPS.local)
  })

  test('本机项 testid 不含 appId / 打开按钮缺 / 空间卡标题不符 / 计数不符 / 分区不在 → 都不过', () => {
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

  test('localCardTestids 排除 open/remove 按钮变体；savedCards 只收带 saved 徽标的卡片', () => {
    expect(localCardTestids(goodReading)).toEqual([`home-myapp-local-gen-ui-app-${APPS.local}`])
    expect(savedCards(goodReading).map((card) => card.identity)).toEqual(['uuid-a'])
    expect(savedCards({ ...goodReading, cards: [] })).toEqual([])
  })
})

// ------------------------------------------------------------------ 会话卡片判定

describe('会话卡片判定（judgeSessionCards）', () => {
  const webviews = [
    { appId: APPS.local, src_tail: `file:///x/genui-apps/${APPS.local}/index.html?poloCard=1&poloSession=${SESSION_ID}` },
    { appId: APPS.space, src_tail: `file:///x/genui-apps/${APPS.space}/index.html?poloCard=2&poloSession=${SESSION_ID}` },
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

  test('正文出现加载错误文字 → 不过且原样记下', () => {
    const judgment = judgeSessionCards(webviews, [], '上面这张卡片提示：此应用无法加载，请重试', APPS)
    expect(judgment.passed).toBe(false)
    expect(judgment.error_text_found).toBe(true)
    expect(judgment.error_matches).toContain('此应用无法加载')
  })

  test('只渲染了一个应用 → 不过', () => {
    const judgment = judgeSessionCards([webviews[0]!], [], '', APPS)
    expect(judgment.passed).toBe(false)
    expect(judgment.space_inline).toBe(false)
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
})

// ------------------------------------------------------------------ conclude-upgrade 判定

describe('conclude-upgrade 判定（judgeUpgradeConclusions / buildConclusionsOutput）', () => {
  const docOverride = { differs_from_old: true, matches_new_build: true, canvas_app_gone: true, passed: true, observed: '覆盖到位' }
  const goodVerify: UpgradeVerifyOutcome = {
    ran: true,
    code: null,
    doc_override: docOverride,
    home_my_apps: { passed: true, local_present: true, local_open_present: true, saved_present: true, count_matches: true, observed: '两项都在，计数 3' },
    local_app_open: { passed: true, target_seen: true, code: null },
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

  test('证据缺项 → not_run；正向证据下的不符 → failed', () => {
    const partial = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, pane_open: undefined } })
    expect(partial['APPNAME-07'].status).toBe('not_run')
    expect(partial['APPNAME-07'].observed).toContain('pane_open')
    expect(partial['APPSKILL-10'].status).toBe('passed') // 文档判定不受影响
    const docFailed = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, doc_override: { ...docOverride, passed: false, matches_new_build: false, observed: '内容不对' } } })
    expect(docFailed['APPSKILL-10'].status).toBe('failed')
    const homeFailed = judgeUpgradeConclusions({ ...goodInputs, verify: { ...goodVerify, home_my_apps: { passed: false, local_present: false, local_open_present: false, saved_present: true, count_matches: false, observed: '本机项缺失' } } })
    expect(homeFailed['APPNAME-07'].status).toBe('failed')
    expect(homeFailed['APPNAME-07'].observed).toContain('本机项缺失')
  })

  test('输出带 schema/source_card 与 docs_sync 摘要', () => {
    const output = buildConclusionsOutput({ ...goodInputs, verify: { ...goodVerify, docs_sync: { user_docs_total: 19, matched_new_build: 18, mismatched: [], user_only: [] } } }, '2026-12-12T00:00:00Z')
    expect(output.schema_version).toBe(1)
    expect(output.source_card).toBe('POO-339')
    expect(output.upgrade_side_facts.notes.join()).toContain('18 个与新构建自带文档一致')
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

  test('extractDevToolsPortFromLog：只看 startOffset 之后，取到的端口要与请求一致', () => {
    const before = '旧的一次启动日志 DevTools listening on ws://127.0.0.1:11111/\n'
    const after = `其他输出\nDevTools listening on ws://127.0.0.1:22345/\n`
    const buffer = Buffer.from(before + after, 'utf8')
    const offset = Buffer.byteLength(before, 'utf8')
    expect(extractDevToolsPortFromLog(buffer, offset)).toBe(22345)
    expect(extractDevToolsPortFromLog(buffer, 0)).toBe(11111)
    expect(extractDevToolsPortFromLog(Buffer.from('nothing here'), 0)).toBeNull()
  })

  test('upgradeInstanceDir / upgradeMarker：与 launch.ts 同一条推导', () => {
    expect(upgradeInstanceDir(973, '/Users/wow/polo-acceptance-poo339-upg')).toBe('/Users/wow/polo-acceptance-poo339-upg/instance-973')
    expect(upgradeMarker('/wk/instance-973')).toBe('/wk/instance-973/run/launch-wrapper.cjs')
  })
})
