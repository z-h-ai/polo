// apps-refactor-space 旅程的纯函数单测（不起客户端、不出网）。
// 覆盖：计数徽标不变式、旧说法扫描、副标题/发布入口判定、保存失败文案归类、
// 成员可见性判定、conclude-space 六场景映射、应用文件挪走与还原（临时目录）。
// 运行：bun test apps/electron/e2e/live-admin/journeys/apps-refactor-space.test.ts
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SPACE_LABELS,
  classifySaveFailureText,
  findForbiddenWordMatches,
  genuiIndexPath,
  indexHtmlPresent,
  judgeCountBadge,
  judgeMemberDirectoryStep,
  judgePublishEntry,
  judgeSpaceScenario,
  judgeSubtitle,
  mapSpaceConclusions,
  moveIndexHtmlAway,
  restoreIndexHtml,
  spaceItemSelector,
  type MemberDirectoryBaseline,
  type MyAppsReading,
  type SpaceConcludeInputs,
} from './apps-refactor-space-lib.ts'

// ------------------------------------------------------------------ 计数徽标不变式

describe('judgeCountBadge（APPNAME-02 的计数不变式）', () => {
  test('徽标 = 本机 + 空间：相等判过，带空白的数字也能解析', () => {
    expect(judgeCountBadge('2', 1, 1).passed).toBe(true)
    expect(judgeCountBadge(' 3 ', 1, 2).passed).toBe(true)
    expect(judgeCountBadge('0', 0, 0).passed).toBe(true)
  })
  test('不相等或读不到徽标判不过', () => {
    const wrong = judgeCountBadge('2', 1, 2)
    expect(wrong.passed).toBe(false)
    expect(wrong.expected).toBe(3)
    expect(wrong.actual).toBe(2)
    expect(judgeCountBadge(null, 0, 1).passed).toBe(false)
    expect(judgeCountBadge('abc', 0, 0).passed).toBe(false)
  })
  test('observed 里带全部原始读数（复核用）', () => {
    const verdict = judgeCountBadge('5', 2, 3)
    expect(verdict.observed).toContain('5')
    expect(verdict.observed).toContain('本机=2')
    expect(verdict.observed).toContain('空间=3')
  })
})

// ------------------------------------------------------------------ 旧说法扫描

describe('findForbiddenWordMatches（APPNAME-03 的「画布/Apps」扫描）', () => {
  test('命中画布与 Apps 并带上下文；「应用」不算命中', () => {
    const hits = findForbiddenWordMatches('调整画布宽度 空间应用 全部 Apps 与应用')
    expect(hits.map((hit) => hit.word)).toEqual(['画布', 'Apps'])
    expect(hits[0]!.context).toContain('调整')
  })
  test('干净文本零命中', () => {
    expect(findForbiddenWordMatches('我的应用 空间应用 全部空间应用')).toEqual([])
    expect(findForbiddenWordMatches('')).toEqual([])
  })
  test('命中数到上限就停（最多 10 条）', () => {
    const hits = findForbiddenWordMatches('画布'.repeat(30))
    expect(hits.length).toBe(10)
  })
})

// ------------------------------------------------------------------ 副标题与发布入口

describe('judgeSubtitle / judgePublishEntry（APPNAME-06 的两半）', () => {
  test('副标题：企业带发布条款、个人短句，逐字相等', () => {
    expect(judgeSubtitle('enterprise', '你在对话里做出来的应用，发布后空间成员可见。').passed).toBe(true)
    expect(judgeSubtitle('personal', '你在对话里做出来的应用。').passed).toBe(true)
    expect(judgeSubtitle('enterprise', '你在对话里做出来的应用。').passed).toBe(false)
    expect(judgeSubtitle('personal', null).passed).toBe(false)
  })
  const rowWithPublish = { buttons: [{ testid: 'home-myapp-publish-abc' }] }
  test('发布入口：企业行上必须有，个人行上必须没有', () => {
    expect(judgePublishEntry('enterprise', [rowWithPublish]).passed).toBe(true)
    expect(judgePublishEntry('enterprise', [{ buttons: [{ testid: 'home-myapp-delete-abc' }] }]).passed).toBe(false)
    expect(judgePublishEntry('personal', [{ buttons: [{ testid: 'home-myapp-delete-abc' }] }]).passed).toBe(true)
    expect(judgePublishEntry('personal', [rowWithPublish]).passed).toBe(false)
    expect(judgePublishEntry('enterprise', []).passed).toBe(false)
    // 个人空间 0 行：无发布入口按空态成立（vacuous），明确记情形。
    const vacuous = judgePublishEntry('personal', [])
    expect(vacuous.passed).toBe(true)
    expect(vacuous.observed).toContain('空态成立')
  })
  test('宽松形状（conclude 投影）：缺 buttons 字段不算发布入口', () => {
    expect(judgePublishEntry('personal', [{}]).passed).toBe(true)
    expect(judgePublishEntry('enterprise', [{}]).passed).toBe(false)
  })
})

// ------------------------------------------------------------------ 保存失败文案

describe('classifySaveFailureText（APPNAME-08 的文案归类）', () => {
  test('新文案命中判过：打包失败 / 通用失败 / 没有可保存的空间', () => {
    expect(classifySaveFailureText('无法将此应用打包保存。').passed).toBe(true)
    expect(classifySaveFailureText('保存应用失败。').passed).toBe(true)
    expect(classifySaveFailureText('当前没有可保存的空间。').passed).toBe(true)
  })
  test('旧文案出现判不过（改名没改干净）', () => {
    const verdict = classifySaveFailureText('固定失败，请重试')
    expect(verdict.passed).toBe(false)
    expect(verdict.matched_old).toContain('固定失败')
    expect(classifySaveFailureText('保存到我的应用失败').matched_old).toContain('保存到我的应用失败')
  })
  test('空文本与无关文本判不过', () => {
    expect(classifySaveFailureText('').passed).toBe(false)
    expect(classifySaveFailureText('已保存到空间').passed).toBe(false)
  })
})

// ------------------------------------------------------------------ 成员可见性

describe('judgeMemberDirectoryStep（APPNAME-09 的两步判定）', () => {
  test('发布前：未发布与本机应用都不在目录 → 过；出现任一 → 不过', () => {
    const clean = judgeMemberDirectoryStep('before_publish', ['分发的应用'], 'BMI 计算器', '加法计算器')
    expect(clean.passed).toBe(true)
    const leakedUnpublished = judgeMemberDirectoryStep('before_publish', ['分发的应用', 'BMI 计算器'], 'BMI 计算器', '加法计算器')
    expect(leakedUnpublished.passed).toBe(false)
    const leakedLocal = judgeMemberDirectoryStep('before_publish', ['加法计算器'], 'BMI 计算器', '加法计算器')
    expect(leakedLocal.passed).toBe(false)
  })
  test('名字为 null（没定位到应用）时不误判泄漏，但 observed 里写 ?（复核可见）', () => {
    const verdict = judgeMemberDirectoryStep('before_publish', [], null, null)
    expect(verdict.passed).toBe(true)
    expect(verdict.observed).toContain('?')
  })
  test('发布后：应用出现在目录 → 过；不在 → 不过', () => {
    expect(judgeMemberDirectoryStep('after_publish', ['BMI 计算器'], 'BMI 计算器', '加法计算器').passed).toBe(true)
    expect(judgeMemberDirectoryStep('after_publish', ['别的应用'], 'BMI 计算器', '加法计算器').passed).toBe(false)
  })
  test('带基线（差值对照）：目录里同名历史行不算泄漏，超出基线才算', () => {
    const baseline: MemberDirectoryBaseline = { unpublished_count: 1, local_count: 1, note: '同名历史已发布行' }
    // 发布前：与基线持平（各 1 行）→ 没泄漏。
    const flat = judgeMemberDirectoryStep('before_publish', ['别的应用', 'BMI 计算器', '加法计算器'], 'BMI 计算器', '加法计算器', baseline)
    expect(flat.passed).toBe(true)
    expect(flat.observed).toContain('基线')
    // 未发布行超出基线 → 泄漏。
    const leaked = judgeMemberDirectoryStep('before_publish', ['别的应用', 'BMI 计算器', 'BMI 计算器', '加法计算器'], 'BMI 计算器', '加法计算器', baseline)
    expect(leaked.passed).toBe(false)
    // 发布后：超出基线 1 行 → 发布生效。
    const visible = judgeMemberDirectoryStep('after_publish', ['别的应用', 'BMI 计算器', 'BMI 计算器', '加法计算器'], 'BMI 计算器', '加法计算器', baseline)
    expect(visible.passed).toBe(true)
    // 发布后：与基线持平 → 违规。
    const notVisible = judgeMemberDirectoryStep('after_publish', ['别的应用', 'BMI 计算器', '加法计算器'], 'BMI 计算器', '加法计算器', baseline)
    expect(notVisible.passed).toBe(false)
  })
})

// ------------------------------------------------------------------ 空间条目选择器（Node 侧构造，不能用 CSS.escape）

describe('spaceItemSelector（切换空间条目的选择器在 Node 构造）', () => {
  test('kind-only 与带名字两种形态；名字含全角括号与引号都安全', () => {
    expect(spaceItemSelector('personal')).toBe('[data-testid="product-space-item"][data-space-kind="personal"]')
    expect(spaceItemSelector('personal', '我的空间'))
      .toBe('[data-testid="product-space-item"][data-space-kind="personal"][data-space-name="我的空间"]')
    // 全角括号是合法的属性值字面量（回归：曾用页面里的 CSS.escape，Node 下 ReferenceError）。
    expect(() => spaceItemSelector('enterprise', '验收企业（POL-324）')).not.toThrow()
    expect(spaceItemSelector('enterprise', '验收企业（POL-324）'))
      .toBe('[data-testid="product-space-item"][data-space-kind="enterprise"][data-space-name="验收企业（POL-324）"]')
  })
  test('名字里的双引号与反斜杠被转义（不破坏属性选择器）', () => {
    const escaped = spaceItemSelector('enterprise', 'a"b\\c')
    expect(escaped).toContain('data-space-name="a\\"b\\\\c"')
  })
})

// ------------------------------------------------------------------ conclude-space 映射

describe('judgeSpaceScenario / mapSpaceConclusions（六场景映射）', () => {
  const goodReading = {
    my_apps: { title: SPACE_LABELS.myAppsTitle, count_badge: '2', subtitle: SPACE_LABELS.subtitleEnterprise },
    counts: { local: 1, space: 1 },
    local_items: [{ testid: 'home-myapp-local-x', label: '加法计算器', badge_local: true, buttons: [] }],
    space_rows: [{ name: 'BMI 计算器', publish_state: SPACE_LABELS.badgeUnpublished, buttons: [{ testid: 'home-myapp-publish-b' }] }],
    directory: { title: SPACE_LABELS.directoryTitle, rows: [] },
    forbidden_word_matches: [] as Array<{ word: string; context: string }>,
  }
  const goodHome: SpaceConcludeInputs['home'] = {
    status: 'ok',
    reading: goodReading as unknown as SpaceConcludeInputs['home'] extends { reading?: infer R } ? R : never,
    all_apps: { entry_found: true, page_title: SPACE_LABELS.allAppsEntry },
    local_open: { passed: true },
    local_remove: { passed: true, count_before: '2', count_after: '1' },
    publish: { passed: true, toast: '已发布到本空间的应用目录。', badge_after: SPACE_LABELS.badgePublished, directory_contains: true },
    withdraw: { passed: true, toast: '已撤回发布', badge_after: SPACE_LABELS.badgeUnpublished, directory_contains: false },
    save_failure: { status: 'ok', text: '无法将此应用打包保存。', verdict: classifySaveFailureText('无法将此应用打包保存。') },
  }
  const goodPersonal: SpaceConcludeInputs['personal'] = {
    status: 'ok',
    switch: { passed: true, current_label: '我的空间' },
    reading: {
      my_apps: { title: SPACE_LABELS.myAppsTitle, count_badge: '2', subtitle: SPACE_LABELS.subtitlePersonal },
      counts: { local: 1, space: 1 },
      space_rows: [{ buttons: [{ testid: 'home-myapp-delete-p' }] }],
    },
    local_open: { passed: true },
    local_remove: { passed: true },
  }
  const goodMember: SpaceConcludeInputs['member'] = {
    status: 'ok',
    before_publish: { ...judgeMemberDirectoryStep('before_publish', [], 'BMI 计算器', '加法计算器'), directory: [] },
    after_publish: { ...judgeMemberDirectoryStep('after_publish', ['BMI 计算器'], 'BMI 计算器', '加法计算器'), directory: ['BMI 计算器'] },
  }

  test('全齐的正向输入：六个场景全过，且 evidence 都指向各阶段文件', () => {
    const inputs: SpaceConcludeInputs = { home: goodHome, personal: goodPersonal, member: goodMember }
    const conclusions = mapSpaceConclusions(inputs)
    expect(Object.keys(conclusions).sort()).toEqual(['APPNAME-02', 'APPNAME-03', 'APPNAME-05', 'APPNAME-06', 'APPNAME-08', 'APPNAME-09'])
    for (const id of ['APPNAME-02', 'APPNAME-03', 'APPNAME-05', 'APPNAME-06', 'APPNAME-08', 'APPNAME-09']) {
      expect(conclusions[id]!.status).toBe('passed')
      expect(conclusions[id]!.evidence.length).toBeGreaterThan(0)
    }
  })

  test('APPNAME-02：计数不对或标题不对判 failed；home 缺席判 not_run', () => {
    const badCount = judgeSpaceScenario('APPNAME-02', { home: { ...goodHome, reading: { ...goodReading, my_apps: { ...goodReading.my_apps, count_badge: '9' } } as unknown as typeof goodHome.reading } })
    expect(badCount.status).toBe('failed')
    const badTitle = judgeSpaceScenario('APPNAME-02', { home: { ...goodHome, reading: { ...goodReading, my_apps: { ...goodReading.my_apps, title: '画布应用' } } as unknown as typeof goodHome.reading } })
    expect(badTitle.status).toBe('failed')
    expect(judgeSpaceScenario('APPNAME-02', {}).status).toBe('not_run')
  })

  test('APPNAME-03：入口缺失 → not_applicable_on_this_build（标题与旧说法都干净）；旧说法在场 → failed', () => {
    const absent = judgeSpaceScenario('APPNAME-03', { home: { ...goodHome, all_apps: { entry_found: false, page_title: null } } })
    expect(absent.status).toBe('not_applicable_on_this_build')
    const dirty = judgeSpaceScenario('APPNAME-03', { home: { ...goodHome, reading: { ...goodReading, forbidden_word_matches: [{ word: '画布', context: '调整画布宽度' }] } as unknown as typeof goodHome.reading } })
    expect(dirty.status).toBe('failed')
    const wrongTitle = judgeSpaceScenario('APPNAME-03', { home: { ...goodHome, reading: { ...goodReading, directory: { title: '画布', rows: [] } } as unknown as typeof goodHome.reading } })
    expect(wrongTitle.status).toBe('failed')
  })

  test('APPNAME-05：四步任一没过就 failed；发布被服务端拒（无明确环境错误码）也记 failed，提示原文入档', () => {
    const inputs: SpaceConcludeInputs = { home: { ...goodHome, withdraw: { passed: false, toast: null, badge_after: SPACE_LABELS.badgePublished, directory_contains: true } } }
    expect(judgeSpaceScenario('APPNAME-05', inputs).status).toBe('failed')
    expect(judgeSpaceScenario('APPNAME-05', {}).status).toBe('not_run')
    const serviceBlocked = judgeSpaceScenario('APPNAME-05', {
      home: { ...goodHome, publish: { passed: false, toast: '无法发布「BMI 计算器」操作失败，请重试。', badge_after: null, directory_contains: false, service_error: true }, withdraw: { passed: false, code: 'PUBLISH_FAILED_WITHDRAW_SKIPPED' } },
    })
    expect(serviceBlocked.status).toBe('failed')
    expect(serviceBlocked.observed).toContain('本机打开=通过')
    expect(serviceBlocked.observed).toContain('无法发布')
    // 客户端明确暴露 HTTP 5xx/网络错误时才记 not_run（当前 result 不携带，故不触发）。
    const envBlocked = judgeSpaceScenario('APPNAME-05', {
      home: { ...goodHome, publish: { passed: false, toast: 'HTTP 502 from admin', badge_after: null, directory_contains: false, service_error: true } },
    })
    expect(envBlocked.status).toBe('failed')
  })

  test('APPNAME-06：个人半边缺 → not_run；副标题错或个人出现发布入口 → failed', () => {
    expect(judgeSpaceScenario('APPNAME-06', { home: goodHome }).status).toBe('not_run')
    const wrongPersonalSubtitle = judgeSpaceScenario('APPNAME-06', {
      home: goodHome,
      personal: { ...goodPersonal, reading: { ...goodPersonal.reading!, my_apps: { ...goodPersonal.reading!.my_apps, subtitle: SPACE_LABELS.subtitleEnterprise } } as typeof goodPersonal.reading },
    })
    expect(wrongPersonalSubtitle.status).toBe('failed')
    const personalPublish = judgeSpaceScenario('APPNAME-06', {
      home: goodHome,
      personal: { ...goodPersonal, reading: { ...goodPersonal.reading!, space_rows: [{ buttons: [{ testid: 'home-myapp-publish-p' }] }] } as typeof goodPersonal.reading },
    })
    expect(personalPublish.status).toBe('failed')
  })

  test('APPNAME-08：没触发（not_run 原因入档）→ not_run；旧文案 → failed', () => {
    const notTriggered = judgeSpaceScenario('APPNAME-08', { home: { ...goodHome, save_failure: { status: 'not_run', text: '按钮已是已保存态' } } })
    expect(notTriggered.status).toBe('not_run')
    expect(notTriggered.observed).toContain('已保存态')
    const oldText = judgeSpaceScenario('APPNAME-08', { home: { ...goodHome, save_failure: { status: 'ok', text: '固定失败', verdict: classifySaveFailureText('固定失败') } } })
    expect(oldText.status).toBe('failed')
    expect(judgeSpaceScenario('APPNAME-08', { home: { ...goodHome, save_failure: undefined } }).status).toBe('not_run')
  })

  test('APPNAME-09：一步缺 → not_run（发布被服务端拒也写明原因）；泄漏或发布后不可见 → failed', () => {
    expect(judgeSpaceScenario('APPNAME-09', { member: { status: 'ok', before_publish: goodMember.before_publish } }).status).toBe('not_run')
    const blockedByService = judgeSpaceScenario('APPNAME-09', {
      member: {
        status: 'ok',
        publish: { passed: false, service_error: true, toast: '无法发布「BMI 计算器」操作失败，请重试。' },
        before_publish: goodMember.before_publish,
      },
    })
    expect(blockedByService.status).toBe('not_run')
    expect(blockedByService.observed).toContain('无法发布')
    // 两步读数都在但发布被服务端拒：发布生效面无法验证 → not_run（前半事实照录）。
    const blockedWithAfter = judgeSpaceScenario('APPNAME-09', {
      member: {
        status: 'ok',
        publish: { passed: false, service_error: true, toast: '无法发布「BMI 计算器」操作失败，请重试。' },
        before_publish: goodMember.before_publish,
        after_publish: { ...judgeMemberDirectoryStep('after_publish', [], 'BMI 计算器', '加法计算器'), directory: [] },
      },
    })
    expect(blockedWithAfter.status).toBe('not_run')
    expect(blockedWithAfter.observed).toContain('无法验证')
    const leaked = judgeSpaceScenario('APPNAME-09', {
      member: {
        status: 'ok',
        before_publish: { ...judgeMemberDirectoryStep('before_publish', ['BMI 计算器'], 'BMI 计算器', '加法计算器'), directory: ['BMI 计算器'] },
        after_publish: goodMember.after_publish,
      },
    })
    expect(leaked.status).toBe('failed')
  })

  test('未知场景 → not_run（判定表没有的 id 不乱判）', () => {
    expect(judgeSpaceScenario('APPNAME-99', {}).status).toBe('not_run')
  })
})

// ------------------------------------------------------------------ MyAppsReading 形状（读数投影与判定契约一致）

describe('MyAppsReading 投影形状（space_rows 的 identity_key / publish_state 进 conclude）', () => {
  test('judgePublishEntry 接 MyAppsReading 的 space_rows 原样', () => {
    const rows: MyAppsReading['space_rows'] = [
      { identity_key: 'app-1', name: 'BMI 计算器', badge_saved: true, publish_state: '未发布', buttons: [{ text: '发布到本空间', testid: 'home-myapp-publish-app-1' }] },
    ]
    expect(judgePublishEntry('enterprise', rows).passed).toBe(true)
  })
})

// ------------------------------------------------------------------ 应用文件挪走与还原

describe('genuiIndexPath / moveIndexHtmlAway / restoreIndexHtml（APPNAME-08 的文件操作）', () => {
  test('genuiIndexPath：会话目录 + data/genui-apps/<appId>/index.html；sessionDir 为 null 返回 null', () => {
    expect(genuiIndexPath('/i/project-sessions/p/s/1', 'app-9')).toBe('/i/project-sessions/p/s/1/data/genui-apps/app-9/index.html')
    expect(genuiIndexPath(null, 'app-9')).toBeNull()
  })

  test('挪走 → 原位缺席、备份在场 → 还原 → 原位回来；目标已存在时不覆盖', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-test-'))
    try {
      const indexPath = join(dir, 'index.html')
      writeFileSync(indexPath, '<html>app</html>', { mode: 0o600 })
      expect(indexHtmlPresent(indexPath)).toBe(true)
      const moved = moveIndexHtmlAway(indexPath, 'away-1')
      expect(moved).not.toBeNull()
      expect(indexHtmlPresent(indexPath)).toBe(false)
      expect(indexHtmlPresent(moved!.saved_path)).toBe(true)
      // 原位被占时不覆盖，如实返回 false。
      writeFileSync(indexPath, 'later', { mode: 0o600 })
      expect(restoreIndexHtml(moved!.saved_path, indexPath)).toBe(false)
      expect(indexHtmlPresent(moved!.saved_path)).toBe(true)
      rmSync(indexPath)
      expect(restoreIndexHtml(moved!.saved_path, indexPath)).toBe(true)
      expect(indexHtmlPresent(indexPath)).toBe(true)
      expect(indexHtmlPresent(moved!.saved_path)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('文件本来就不在 → moveIndexHtmlAway 返回 null（not_run 的依据）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-test-'))
    try {
      expect(moveIndexHtmlAway(join(dir, 'missing.html'), 'away-2')).toBeNull()
      expect(restoreIndexHtml(join(dir, 'nope'), join(dir, 'target'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
