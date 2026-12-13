// apps-refactor-space 旅程的纯函数单测（不起客户端、不出网）。
// 覆盖：计数徽标不变式、旧说法扫描、「我的应用」分区扫描投影、副标题/发布入口三态判定
// （个人 0 行 not_run）、成员可见性三步判定（读失败/基线缺失/名字缺失 not_run）、目录基线
// 差值判定、行 id 解析（歧义不点击）、阶段绑定校验、保存失败文案归类、conclude-space 六
// 场景映射（含环境受阻不掩盖泄漏）、聊天区/页签/卡片按钮的页内探针（按真实 DOM 顺序造假
// DOM）、环境受阻信号分类（聊天文字 / diag.log / 会话 jsonl）、index.html 挪走与还原
// （pending-restore，临时目录）、--reuse 校验与结果落盘建目录（临时目录）。
// 运行：bun test apps/electron/e2e/live-admin/journeys/apps-refactor-space.test.ts
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHAT_ENV_ERROR_SNIPPETS,
  ENV_DIAG_ERROR_CODES,
  SPACE_LABELS,
  buildSpaceRowStep,
  carrierProbe,
  classifyChatEnvErrorText,
  classifySaveFailureText,
  classifyStepError,
  clearPendingRestore,
  collectEnvFailureEvidence,
  combineSpaceStatuses,
  findCardButtonByTitleAnchor,
  findForbiddenWordMatches,
  focusMatchesSpaceItem,
  genuiIndexPath,
  indexHtmlPresent,
  isEnvClassDiagFailure,
  isSafeIdToken,
  judgeCountBadge,
  judgeDirectoryContainsByDelta,
  judgeLocalOpenEvidence,
  judgeMemberPhaseVerdicts,
  judgeMemberDirectoryStep,
  judgePhaseBinding,
  judgePublishEntry,
  judgeSpaceScenario,
  judgeSubtitle,
  mapSpaceConclusions,
  localItemTestId,
  moveIndexHtmlAway,
  myAppsSectionReadOk,
  parseDiagFailureLine,
  parseSessionJsonlApiErrorLine,
  pendingRestorePath,
  probeChatArea,
  readPendingRestore,
  resolveByIdOrUniqueName,
  restoreFromPending,
  restoreIndexHtml,
  scanDiagFailures,
  scanSessionJsonlForApiErrors,
  shouldClickRemoveConfirm,
  spaceItemSelector,
  stepSegmentStatus,
  topbarTabsProbe,
  type MemberDirectoryBaseline,
  type MyAppsReading,
  type SpaceConcludeInputs,
  type TopbarTabReading,
} from './apps-refactor-space-lib.ts'
import { expectedLocalTestIdOf, resolveEvidenceDir, stampGeneratedAt, validateReuseState, writeResultJson } from './apps-refactor-space.ts'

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

describe('judgeSubtitle / judgePublishEntry（APPNAME-06 的三段）', () => {
  test('副标题：企业带发布条款、个人短句，逐字相等', () => {
    expect(judgeSubtitle('enterprise', '你在对话里做出来的应用，发布后空间成员可见。').passed).toBe(true)
    expect(judgeSubtitle('personal', '你在对话里做出来的应用。').passed).toBe(true)
    expect(judgeSubtitle('enterprise', '你在对话里做出来的应用。').passed).toBe(false)
    expect(judgeSubtitle('personal', null).passed).toBe(false)
  })
  const rowWithPublish = { buttons: [{ testid: 'home-myapp-publish-abc' }] }
  test('发布入口：企业行上必须有，个人行上必须没有', () => {
    expect(judgePublishEntry('enterprise', [rowWithPublish]).status).toBe('passed')
    expect(judgePublishEntry('enterprise', [{ buttons: [{ testid: 'home-myapp-delete-abc' }] }]).status).toBe('failed')
    expect(judgePublishEntry('personal', [{ buttons: [{ testid: 'home-myapp-delete-abc' }] }]).status).toBe('passed')
    expect(judgePublishEntry('personal', [rowWithPublish]).status).toBe('failed')
    // 翻转 T:116（N10）：企业 0 行可能是分区没读到/加载失败——不再判 failed，记 not_run。
    expect(judgePublishEntry('enterprise', []).status).toBe('not_run')
    expect(judgePublishEntry('enterprise', []).observed).toContain('无法验证')
  })
  test('修复 H1：个人空间 0 行不再按空态 vacuous 通过——记 not_run（空态证明不了「无发布入口」）', () => {
    // 负输入复现：本环境个人空间 setup 被 402 挡住 → 0 行，旧行为会 passed。
    const vacuous = judgePublishEntry('personal', [])
    expect(vacuous.status).toBe('not_run')
    expect(vacuous.passed).toBe(false)
    expect(vacuous.observed).toContain('无法验证')
  })
  test('宽松形状（conclude 投影）：缺 buttons 字段不算发布入口', () => {
    expect(judgePublishEntry('personal', [{}]).status).toBe('passed')
    expect(judgePublishEntry('enterprise', [{}]).status).toBe('failed')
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

describe('judgeMemberPhaseVerdicts（APPNAME-09 的接线组装：基线来自 setup，真实形状）', () => {
  // 真实形状：基线是 setup 生成任何应用之前记录的 state.directory_baseline（企业空间目录共享），
  // 名字带本轮唯一后缀（N2）——不再手搭「发布前读数自比」的基线（那会让泄漏恒通过）。
  const base = (rows: string[], readOk = true) => ({ rows, read_ok: readOk })
  test('端到端（新 setup 形状）：基线 []、发布前干净、发布后出现 → before passed / after passed', () => {
    const v = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: base([]),
      after: base(['BMI 计算器 · k7f2']),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(v.before.status).toBe('passed')
    expect(v.after.status).toBe('passed')
    expect(v.before.observed).toContain('state.directory_baseline')
  })
  test('泄漏（真实形状）：基线 []，发布前目录已出现本轮应用 → before failed（产品性失败）', () => {
    const leaked = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: base(['分发的应用', 'BMI 计算器 · k7f2']),
      after: base(['分发的应用', 'BMI 计算器 · k7f2']),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(leaked.before.status).toBe('failed')
    const localLeaked = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: base(['加法计算器 · k7f2']),
      after: base([]),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(localLeaked.before.status).toBe('failed')
  })
  test('基线缺失（setup 没记录）→ 两步 not_run BASELINE_UNAVAILABLE（不得拿空数组冒充干净目录）', () => {
    const v = judgeMemberPhaseVerdicts({
      directory_baseline: null,
      before: base([]),
      after: base([]),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(v.before.status).toBe('not_run')
    expect(v.before.code).toBe('BASELINE_UNAVAILABLE')
    expect(v.after.code).toBe('BASELINE_UNAVAILABLE')
    expect(v.before.observed).toContain('state.directory_baseline')
  })
  test('唯一名前提被破坏（CLI 可产出：setup 基线里已有同名行）→ not_run BASELINE_PREMISE_BROKEN', () => {
    const v = judgeMemberPhaseVerdicts({
      directory_baseline: ['BMI 计算器 · k7f2'],
      before: base(['BMI 计算器 · k7f2']),
      after: base(['BMI 计算器 · k7f2']),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(v.before.status).toBe('not_run')
    expect(v.before.code).toBe('BASELINE_PREMISE_BROKEN')
    expect(v.before.observed).toContain('唯一名前提被破坏')
  })
  test('空间标签不可证实 → 两步 not_run SPACE_LABEL_UNVERIFIED（读数只照录）', () => {
    const v = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: base([]),
      after: base([]),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: false,
    })
    expect(v.before.code).toBe('SPACE_LABEL_UNVERIFIED')
    expect(v.after.code).toBe('SPACE_LABEL_UNVERIFIED')
  })
  test('R8：发布后本机应用也出现在成员目录（本机应用泄漏）→ after failed', () => {
    const v = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: base([]),
      after: base(['BMI 计算器 · k7f2', '加法计算器 · k7f2']),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(v.after.status).toBe('failed')
    expect(v.after.observed).toContain('发布后本机应用泄漏')
    // 纯步判定同语义（基线 local_count=0，发布后 A 出现 → failed）。
    const stepCtx = { read_ok: true, baseline_ok: true }
    const direct = judgeMemberDirectoryStep('after_publish', ['BMI 计算器', '加法计算器'], 'BMI 计算器', '加法计算器', stepCtx, { unpublished_count: 0, local_count: 0 })
    expect(direct.status).toBe('failed')
    expect(direct.observed).toContain('本机「加法计算器」1 行')
    // 对照：发布后只有 B 可见、A 没出现 → passed。
    const clean = judgeMemberDirectoryStep('after_publish', ['BMI 计算器'], 'BMI 计算器', '加法计算器', stepCtx, { unpublished_count: 0, local_count: 0 })
    expect(clean.status).toBe('passed')
  })
  test('发布前读失败 / after 缺失 → 对应 not_run（读数不可信不判 failed）', () => {
    const readFail = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: base([], false),
      after: base([]),
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(readFail.before.status).toBe('not_run')
    expect(readFail.before.code).toBe('DIRECTORY_READ_FAILED')
    const afterMissing = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: base([]),
      after: null,
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    expect(afterMissing.after.status).toBe('not_run')
  })
})

describe('judgeMemberDirectoryStep（APPNAME-09 的纯步判定，三态）', () => {
  const okCtx = { read_ok: true, baseline_ok: true }
  test('发布前：基线对照下未发布与本机应用都没多 → 过；超出基线 → failed（产品性失败）', () => {
    const clean = judgeMemberDirectoryStep('before_publish', ['分发的应用'], 'BMI 计算器', '加法计算器', okCtx, { unpublished_count: 0, local_count: 0 })
    expect(clean.status).toBe('passed')
    const leakedUnpublished = judgeMemberDirectoryStep('before_publish', ['分发的应用', 'BMI 计算器'], 'BMI 计算器', '加法计算器', okCtx, { unpublished_count: 0, local_count: 0 })
    expect(leakedUnpublished.status).toBe('failed')
    const leakedLocal = judgeMemberDirectoryStep('before_publish', ['加法计算器'], 'BMI 计算器', '加法计算器', okCtx, { unpublished_count: 0, local_count: 0 })
    expect(leakedLocal.status).toBe('failed')
  })
  test('翻转 T:129-133（M2）：名字缺失不再空判通过——记 not_run（NAME_MISSING）', () => {
    // 负输入复现：旧行为「名字为 null → passed」。
    const verdict = judgeMemberDirectoryStep('before_publish', [], null, null, okCtx, { unpublished_count: 0, local_count: 0 })
    expect(verdict.status).toBe('not_run')
    expect(verdict.passed).toBe(false)
    expect(verdict.code).toBe('NAME_MISSING')
    expect(verdict.observed).toContain('?')
  })
  test('M2：目录读失败 → not_run；基线缺失 → not_run（不再退化成按名字在不在）', () => {
    const readFail = judgeMemberDirectoryStep('before_publish', [], 'BMI 计算器', '加法计算器', { read_ok: false, baseline_ok: false }, { unpublished_count: 0, local_count: 0 })
    expect(readFail.status).toBe('not_run')
    expect(readFail.code).toBe('DIRECTORY_READ_FAILED')
    const noBaseline = judgeMemberDirectoryStep('before_publish', ['别的应用'], 'BMI 计算器', '加法计算器', { read_ok: true, baseline_ok: false })
    expect(noBaseline.status).toBe('not_run')
    expect(noBaseline.code).toBe('BASELINE_UNAVAILABLE')
  })
  test('发布后：超出基线 → 过；与基线持平 → failed；缺基线 → not_run', () => {
    const baseline: MemberDirectoryBaseline = { unpublished_count: 1, local_count: 0 }
    const visible = judgeMemberDirectoryStep('after_publish', ['别的应用', 'BMI 计算器', 'BMI 计算器'], 'BMI 计算器', '加法计算器', okCtx, baseline)
    expect(visible.status).toBe('passed')
    const notVisible = judgeMemberDirectoryStep('after_publish', ['别的应用', 'BMI 计算器'], 'BMI 计算器', '加法计算器', okCtx, baseline)
    expect(notVisible.status).toBe('failed')
    const noBaseline = judgeMemberDirectoryStep('after_publish', ['BMI 计算器'], 'BMI 计算器', '加法计算器', { read_ok: true, baseline_ok: false })
    expect(noBaseline.status).toBe('not_run')
    expect(noBaseline.code).toBe('BASELINE_UNAVAILABLE')
  })
  test('带基线（差值对照）：目录里同名历史行不算泄漏，超出基线才算', () => {
    const baseline: MemberDirectoryBaseline = { unpublished_count: 1, local_count: 1, note: '同名历史已发布行' }
    const flat = judgeMemberDirectoryStep('before_publish', ['别的应用', 'BMI 计算器', '加法计算器'], 'BMI 计算器', '加法计算器', okCtx, baseline)
    expect(flat.status).toBe('passed')
    expect(flat.observed).toContain('基线')
    const leaked = judgeMemberDirectoryStep('before_publish', ['别的应用', 'BMI 计算器', 'BMI 计算器', '加法计算器'], 'BMI 计算器', '加法计算器', okCtx, baseline)
    expect(leaked.status).toBe('failed')
  })
})

describe('judgeDirectoryContainsByDelta（APPNAME-05 的目录基线差值，M4）', () => {
  test('发布后：超出基线 → 过；持平 → failed', () => {
    const pass = judgeDirectoryContainsByDelta('after_publish', ['旧行', 'BMI 计算器', 'BMI 计算器'], 'BMI 计算器', 1, true)
    expect(pass.status).toBe('passed')
    const fail = judgeDirectoryContainsByDelta('after_publish', ['旧行', 'BMI 计算器'], 'BMI 计算器', 1, true)
    expect(fail.status).toBe('failed')
  })
  test('撤回后：回到基线 → 过；仍超出基线 → failed；比基线少如实带说明', () => {
    // 基线 1 = 发布前目录里已有 1 行同名历史行；撤回后应回到 1。
    const pass = judgeDirectoryContainsByDelta('after_withdraw', ['旧行', 'BMI 计算器'], 'BMI 计算器', 1, true)
    expect(pass.status).toBe('passed')
    const fail = judgeDirectoryContainsByDelta('after_withdraw', ['旧行', 'BMI 计算器', 'BMI 计算器'], 'BMI 计算器', 1, true)
    expect(fail.status).toBe('failed')
    const less = judgeDirectoryContainsByDelta('after_withdraw', [], 'BMI 计算器', 1, true)
    expect(less.status).toBe('passed')
    expect(less.observed).toContain('比基线还少')
  })
  test('读失败 / 缺基线 / 缺名字 → not_run（旧实现读失败返回空数组曾让撤回空态误判通过）', () => {
    const readFail = judgeDirectoryContainsByDelta('after_withdraw', [], 'BMI 计算器', 1, false)
    expect(readFail.status).toBe('not_run')
    expect(readFail.code).toBe('DIRECTORY_READ_FAILED')
    const noBaseline = judgeDirectoryContainsByDelta('after_publish', ['BMI 计算器'], 'BMI 计算器', null, true)
    expect(noBaseline.status).toBe('not_run')
    expect(noBaseline.code).toBe('BASELINE_UNAVAILABLE')
    const noName = judgeDirectoryContainsByDelta('after_publish', ['BMI 计算器'], '', 0, true)
    expect(noName.status).toBe('not_run')
    expect(noName.code).toBe('NAME_MISSING')
  })
})

// ------------------------------------------------------------------ 行 id 解析（H3）

describe('resolveByIdOrUniqueName（行定位 id 优先，歧义不点击）', () => {
  const rows = [
    { identity_key: 'row-a', name: 'BMI 计算器' },
    { identity_key: 'row-b', name: 'BMI 计算器' },
    { identity_key: 'row-c', name: '加法计算器' },
  ]
  const idOf = (row: { identity_key: string | null }) => row.identity_key
  const nameOf = (row: { name: string }) => row.name
  test('id 命中直接用（不做硬编码 UUID 排除）', () => {
    const hit = resolveByIdOrUniqueName(rows, 'row-b', 'BMI 计算器', idOf, nameOf)
    expect(hit.row).toBe(rows[1])
    expect(hit.matched_by).toBe('id')
    expect(hit.ambiguous).toBe(false)
  })
  test('id 缺失且同名唯一 → 兜底命中；id 缺失且同名多行 → ambiguous（负输入复现旧「取第一行」行为）', () => {
    const unique = resolveByIdOrUniqueName([rows[2]!], null, '加法计算器', idOf, nameOf)
    expect(unique.matched_by).toBe('unique_name')
    const ambiguous = resolveByIdOrUniqueName(rows, null, 'BMI 计算器', idOf, nameOf)
    expect(ambiguous.row).toBeNull()
    expect(ambiguous.ambiguous).toBe(true)
    expect(ambiguous.same_name_count).toBe(2)
  })
  test('翻转 T:253-258（N11）：id 有记录但没命中 → id_missed，绝不按名字点另一行（哪怕名字唯一）', () => {
    // 负输入复现旧行为：id 没命中还按唯一名字兜底——会把别的轮次的行点掉。
    const missed = resolveByIdOrUniqueName([rows[2]!], 'row-zzz', '加法计算器', idOf, nameOf)
    expect(missed.row).toBeNull()
    expect(missed.id_missed).toBe(true)
    expect(missed.matched_by).toBeNull()
    // 同名多行 + id 未命中同样不猜（不是 ambiguous：原因明确是 id 失配）。
    const missedDup = resolveByIdOrUniqueName(rows, 'row-zzz', 'BMI 计算器', idOf, nameOf)
    expect(missedDup.row).toBeNull()
    expect(missedDup.id_missed).toBe(true)
    expect(missedDup.ambiguous).toBe(false)
  })
  test('id 为 null（旧格式状态没记录 id）才允许同名唯一兜底', () => {
    const fallback = resolveByIdOrUniqueName([rows[2]!], null, '加法计算器', idOf, nameOf)
    expect(fallback.matched_by).toBe('unique_name')
    expect(fallback.id_missed).toBe(false)
  })
  test('名字为空 / 零命中 → 未找到且不 ambiguous', () => {
    expect(resolveByIdOrUniqueName(rows, null, '', idOf, nameOf).row).toBeNull()
    expect(resolveByIdOrUniqueName(rows, null, '不存在', idOf, nameOf).ambiguous).toBe(false)
  })
})

// ------------------------------------------------------------------ 阶段绑定（H2）

describe('judgePhaseBinding（结论只认比 setup 新、同构建、同会话的结果）', () => {
  const setup = { saved_at: '2026-12-12T10:00:00.000Z', repo_head: 'head-1', session_id: 's-1' }
  test('正例：generated_at 更晚、repo_head/session_id 一致 → ok', () => {
    const verdict = judgePhaseBinding(setup, { generated_at: '2026-12-12T11:00:00.000Z', repo_head: 'head-1', session_id: 's-1' })
    expect(verdict.ok).toBe(true)
    expect(verdict.problems).toEqual([])
  })
  test('负输入复现：result.generated_at 早于 setup.saved_at（旧轮次遗留）→ 不 ok', () => {
    const verdict = judgePhaseBinding(setup, { generated_at: '2026-12-12T09:00:00.000Z', repo_head: 'head-1', session_id: 's-1' })
    expect(verdict.ok).toBe(false)
    expect(verdict.problems[0]).toContain('早于 setup.saved_at')
  })
  test('repo_head / session_id 不一致 → 不 ok；缺 generated_at → 不 ok', () => {
    expect(judgePhaseBinding(setup, { generated_at: '2026-12-12T11:00:00.000Z', repo_head: 'head-2', session_id: 's-1' }).ok).toBe(false)
    expect(judgePhaseBinding(setup, { generated_at: '2026-12-12T11:00:00.000Z', repo_head: 'head-1', session_id: 's-9' }).ok).toBe(false)
    expect(judgePhaseBinding(setup, { repo_head: 'head-1', session_id: 's-1' }).ok).toBe(false)
  })
  test('setup 事实缺失 → 不 ok（不能默默放行）', () => {
    expect(judgePhaseBinding({}, { generated_at: '2026-12-12T11:00:00.000Z' }).ok).toBe(false)
  })
})

// ------------------------------------------------------------------ 段状态组合与单步投影

describe('combineSpaceStatuses / stepSegmentStatus', () => {
  test('组合优先级：failed > not_run > not_applicable > passed', () => {
    expect(combineSpaceStatuses(['passed', 'passed'])).toBe('passed')
    expect(combineSpaceStatuses(['passed', 'not_run'])).toBe('not_run')
    expect(combineSpaceStatuses(['not_run', 'not_applicable_on_this_build'])).toBe('not_run')
    expect(combineSpaceStatuses(['passed', 'not_applicable_on_this_build'])).toBe('not_applicable_on_this_build')
    expect(combineSpaceStatuses(['passed', 'failed'])).toBe('failed')
  })
  test('单步投影：显式 not_run / env_blocked / 歧义与缺证据类 code → not_run；service_error（toast 旁证）单独出现是 failed（N6）', () => {
    expect(stepSegmentStatus({ passed: true })).toBe('passed')
    expect(stepSegmentStatus({ passed: false, not_run: true })).toBe('not_run')
    expect(stepSegmentStatus({ passed: false, env_blocked: true })).toBe('not_run')
    expect(stepSegmentStatus({ passed: false, code: 'SPACE_ROW_AMBIGUOUS' })).toBe('not_run')
    expect(stepSegmentStatus({ passed: false, code: 'SPACE_ROW_ID_MISSED' })).toBe('not_run')
    expect(stepSegmentStatus({ passed: false, code: 'LOCAL_OPEN_BASELINE_UNAVAILABLE' })).toBe('not_run')
    // N6：service_error（toast「无法发布」）只是旁证，无带状态证据时按产品失败。
    expect(stepSegmentStatus({ passed: false, service_error: true })).toBe('failed')
    expect(stepSegmentStatus({ passed: false })).toBe('failed')
    expect(stepSegmentStatus(undefined)).toBe('not_run')
  })
})

// ------------------------------------------------------------------ 空间条目选择器（Node 侧构造，不能用 CSS.escape）

describe('spaceItemSelector / focusMatchesSpaceItem（切换空间条目）', () => {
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
  test('修复 M7：键盘兜底的回车门控只在 kind/name 匹配时为真', () => {
    expect(focusMatchesSpaceItem('personal', '我的空间', 'personal', '我的空间')).toBe(true)
    expect(focusMatchesSpaceItem('personal', null, 'personal')).toBe(true)
    expect(focusMatchesSpaceItem('enterprise', '我的空间', 'personal', '我的空间')).toBe(false)
    expect(focusMatchesSpaceItem('personal', '别的空间', 'personal', '我的空间')).toBe(false)
    expect(focusMatchesSpaceItem(null, null, 'enterprise')).toBe(false)
  })
})

// ------------------------------------------------------------------ 移除确认框门控（L2）

describe('shouldClickRemoveConfirm（见到 confirm-dialog 先核对标题）', () => {
  test('「移除 <名>」标题且含本项名 → 点；其他对话框（如发布确认）→ 不点；标题读不到 → 不点', () => {
    expect(shouldClickRemoveConfirm('移除 加法计算器？', '加法计算器')).toBe(true)
    expect(shouldClickRemoveConfirm('移除 加法计算器？', null)).toBe(true)
    expect(shouldClickRemoveConfirm('发布「BMI 计算器」？', '加法计算器')).toBe(false)
    expect(shouldClickRemoveConfirm('移除 别的应用？', '加法计算器')).toBe(false)
    expect(shouldClickRemoveConfirm('(对话框在，标题没读到)', '加法计算器')).toBe(false)
    expect(shouldClickRemoveConfirm(null, '加法计算器')).toBe(false)
  })
})

// ------------------------------------------------------------------ id 记号校验（L1）

describe('isSafeIdToken / genuiIndexPath（app id 按产品模式校验）', () => {
  test('正例：产品 id 形态全过（genui appId、UUID、gen-ui-app- 前缀）', () => {
    expect(isSafeIdToken('app-mxkpaw5d-57b7ab4b')).toBe(true)
    expect(isSafeIdToken('dd46d6a9-dd21-413e-a0ca-53de8f5eae59')).toBe(true)
    expect(isSafeIdToken('gen-ui-app-app-mxkpaw5d-57b7ab4b')).toBe(true)
  })
  test('负输入复现：含 ..、/、空串、空白的 id 一律拒绝（防止越出应用目录）', () => {
    expect(isSafeIdToken('../../etc')).toBe(false)
    expect(isSafeIdToken('a..b')).toBe(false)
    expect(isSafeIdToken('a/b')).toBe(false)
    expect(isSafeIdToken('')).toBe(false)
    expect(isSafeIdToken(' app')).toBe(false)
    expect(isSafeIdToken(null)).toBe(false)
    expect(isSafeIdToken(undefined)).toBe(false)
  })
  test('genuiIndexPath 对非法 id 返回 null（旧实现会拼出越出应用目录的路径）', () => {
    expect(genuiIndexPath('/i/sessions/s1', '../../other-app')).toBeNull()
    expect(genuiIndexPath('/i/sessions/s1', 'app-9')).toBe('/i/sessions/s1/data/genui-apps/app-9/index.html')
    expect(genuiIndexPath(null, 'app-9')).toBeNull()
  })
})

// ------------------------------------------------------------------ 本机打开证据（M3）

describe('judgeLocalOpenEvidence（R1：「打开」证据 = 页签激活翻转 + 载体非零 + guest 健康）', () => {
  // 产品事实：openAppTabAtom 对已有同 app.id 页签只激活不新开，WebTabLayer 常驻挂载 webview
  // （非激活仅 CSS 隐藏）——「新 target」不是判据，只作观察字段 new_target_seen。
  const tab = (active: boolean): TopbarTabReading => ({ text: 'BMI 计算器', active, tab_id: 'webapp-4f2a90c1', app_id: 'gen-ui-app-b1', tab_type: 'webapp', source: 'topbar-tab' })
  const carrierHidden = { width: 0, height: 0, visible: false }
  const carrierVisible = { width: 1200, height: 800, visible: true }
  test('正例（产品主形态：已有页签激活翻转）→ 过，observed 带激活迁移与载体变化', () => {
    const verdict = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(true)],
      carrier_before: carrierHidden,
      carrier_after: carrierVisible,
      guest_ok: true,
      new_target_seen: false,
      target_url_tail: 'index.html',
      app_id: 'b1',
    })
    expect(verdict.passed).toBe(true)
    expect(verdict.not_run).toBe(false)
    expect(verdict.tab_active).toBe(true)
    expect(verdict.observed).toContain('data-active false→true')
    expect(verdict.observed).toContain('载体 0x0隐藏→1200x800 可见')
    expect(verdict.observed).toContain('无新目标（已有页签被激活')
  })
  test('正例（首次打开：点击前没有本应用页签）→ 过；new_target_seen 作为观察字段如实记录', () => {
    const verdict = judgeLocalOpenEvidence({
      tabs_before: [],
      tabs_after: [tab(true)],
      carrier_before: null,
      carrier_after: carrierVisible,
      guest_ok: true,
      new_target_seen: true,
      target_url_tail: 'index.html',
      app_id: 'b1',
    })
    expect(verdict.passed).toBe(true)
    expect(verdict.observed).toContain('首次打开')
    expect(verdict.observed).toContain('观察到新 webview 目标')
    expect(verdict.new_target_seen).toBe(true)
  })
  test('R1 负输入复现：点击后没有新 target（产品只激活已有页签）不再判 not_run——上面的主形态正例即证明', () => {
    // 主形态正例 new_target_seen=false 仍 passed；本例只复核字段透传。
    const verdict = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(true)],
      carrier_before: carrierHidden,
      carrier_after: carrierVisible,
      guest_ok: true,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    expect(verdict.passed).toBe(true)
    expect(verdict.new_target_seen).toBe(false)
  })
  test('点击前页签已是激活态 → not_run（LOCAL_OPEN_ALREADY_ACTIVE：点击没有可观察效果）', () => {
    const verdict = judgeLocalOpenEvidence({
      tabs_before: [tab(true)],
      tabs_after: [tab(true)],
      carrier_before: carrierVisible,
      carrier_after: carrierVisible,
      guest_ok: true,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    expect(verdict.not_run).toBe(true)
    expect(verdict.code).toBe('LOCAL_OPEN_ALREADY_ACTIVE')
  })
  test('点击后仍未激活 → failed（TAB_NOT_ACTIVE，产品问题）；载体不可见/缺席 → failed（LOCAL_OPEN_CARRIER_NOT_VISIBLE）', () => {
    const notActive = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(false)],
      carrier_before: carrierHidden,
      carrier_after: carrierHidden,
      guest_ok: true,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    expect(notActive.passed).toBe(false)
    expect(notActive.not_run).toBe(false)
    expect(notActive.code).toBe('TAB_NOT_ACTIVE')
    const carrierGone = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(true)],
      carrier_before: carrierHidden,
      carrier_after: null,
      guest_ok: true,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    // 发版构建实跑更正：顶层应用页签的载体是原生视图，DOM 没有 webview 元素
    // （carrier_after=null）——此时载体证据由 guest 健康接棒，guest_ok=true 即通过。
    expect(carrierGone.passed).toBe(true)
    expect(carrierGone.not_run).toBe(false)
    expect(carrierGone.code).toBeUndefined()
    const carrierZero = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(true)],
      carrier_before: carrierHidden,
      carrier_after: carrierHidden,
      guest_ok: true,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    expect(carrierZero.code).toBe('LOCAL_OPEN_CARRIER_NOT_VISIBLE')
    expect(carrierZero.observed).toContain('0x0')
  })
  test('guest 附着失败 → not_run（LOCAL_OPEN_GUEST_UNHEALTHY：健康证据拿不到）', () => {
    const verdict = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(true)],
      carrier_before: carrierHidden,
      carrier_after: carrierVisible,
      guest_ok: false,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    expect(verdict.not_run).toBe(true)
    expect(verdict.code).toBe('LOCAL_OPEN_GUEST_UNHEALTHY')
    // 原生载体（DOM 无 webview）+ guest 附着失败 → not_run（健康证据拿不到）
    const nativeNoGuest = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(true)],
      carrier_before: null,
      carrier_after: null,
      guest_ok: false,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    expect(nativeNoGuest.not_run).toBe(true)
    expect(nativeNoGuest.code).toBe('LOCAL_OPEN_GUEST_UNHEALTHY')
    expect(nativeNoGuest.observed).toContain('原生视图')
  })
  test('页面没有 topbar-tab / 没有 data-app-id / 没有本应用页签 → not_run', () => {
    const noMarkers = judgeLocalOpenEvidence({ tabs_before: [], tabs_after: [], carrier_before: null, carrier_after: null, guest_ok: false, new_target_seen: false, target_url_tail: null, app_id: 'b1' })
    expect(noMarkers.not_run).toBe(true)
    expect(noMarkers.code).toBe('TOPBAR_TAB_MARKERS_MISSING')
    const noAppId: TopbarTabReading[] = [{ text: 'Polo', active: true, tab_id: 'polo', app_id: null, tab_type: 'polo', source: 'topbar-tab' }]
    const noAppIdVerdict = judgeLocalOpenEvidence({ tabs_before: [], tabs_after: noAppId, carrier_before: null, carrier_after: null, guest_ok: false, new_target_seen: false, target_url_tail: null, app_id: 'b1' })
    expect(noAppIdVerdict.not_run).toBe(true)
    expect(noAppIdVerdict.code).toBe('TOPBAR_TAB_APP_ID_MISSING')
    const otherApp: TopbarTabReading[] = [{ text: '别的', active: true, tab_id: 'webapp-x', app_id: 'gen-ui-app-z9', tab_type: 'webapp', source: 'topbar-tab' }]
    const notFound = judgeLocalOpenEvidence({ tabs_before: [], tabs_after: otherApp, carrier_before: null, carrier_after: null, guest_ok: false, new_target_seen: false, target_url_tail: null, app_id: 'b1' })
    expect(notFound.not_run).toBe(true)
    expect(notFound.code).toBe('TAB_ID_NOT_FOUND')
  })
  test('R3：两个同 app_id 页签只有后者激活 → 过（find 改「存在任一激活的同 app_id 页签」）', () => {
    const verdict = judgeLocalOpenEvidence({
      tabs_before: [tab(false)],
      tabs_after: [tab(false), { ...tab(true), tab_id: 'webapp-99' }],
      carrier_before: carrierHidden,
      carrier_after: carrierVisible,
      guest_ok: true,
      new_target_seen: false,
      target_url_tail: null,
      app_id: 'b1',
    })
    expect(verdict.passed).toBe(true)
  })
})

describe('carrierProbe（R1：本机应用 webview 载体读数；同一应用可能内嵌卡 + 页签两个 webview，取非零者）', () => {
  const makeWv = (src: string, w: number, h: number) => fakeEl('webview', { attrs: { src }, rect: { width: w, height: h, top: 0, bottom: h, x: 0, y: 0 } })
  const docOf = (wvs: ReturnType<typeof asProbeEl>[]) => ({ querySelectorAll: () => wvs })
  test('单个匹配 → 读出矩形与可见性；不匹配/缺席 → null', () => {
    const hit = asProbeEl(makeWv('file:///x/data/genui-apps/b1/index.html?poloCard=c', 1200, 800))
    expect(carrierProbe(docOf([hit]), '/genui-apps/b1/index.html')).toEqual({ width: 1200, height: 800, visible: true })
    const hidden = asProbeEl(makeWv('file:///x/data/genui-apps/b1/index.html', 0, 0))
    expect(carrierProbe(docOf([hidden]), '/genui-apps/b1/index.html')).toEqual({ width: 0, height: 0, visible: false })
    const other = asProbeEl(makeWv('file:///x/data/genui-apps/zz/index.html', 100, 100))
    expect(carrierProbe(docOf([other]), '/genui-apps/b1/index.html')).toBeNull()
    expect(carrierProbe(docOf([]), '/genui-apps/b1/index.html')).toBeNull()
  })
  test('发版构建实跑形态：内嵌卡（0x0，前面非会话面时常驻隐藏）在前、页签载体（非零）在后 → 取非零的页签载体', () => {
    const inlineHidden = asProbeEl(makeWv('file:///x/data/genui-apps/b1/index.html?poloCard=b1-canvas-0', 0, 0))
    const tabCarrier = asProbeEl(makeWv('file:///x/data/genui-apps/b1/index.html', 1200, 800))
    expect(carrierProbe(docOf([inlineHidden, tabCarrier]), '/genui-apps/b1/index.html')).toEqual({ width: 1200, height: 800, visible: true })
    // 顺序反过来也一样
    expect(carrierProbe(docOf([tabCarrier, inlineHidden]), '/genui-apps/b1/index.html')).toEqual({ width: 1200, height: 800, visible: true })
  })
  test('两个都零矩形（页签载体还没布好）→ 如实报 0/不可见，不抓别的应用', () => {
    const inlineHidden = asProbeEl(makeWv('file:///x/data/genui-apps/b1/index.html', 0, 0))
    const tabZero = asProbeEl(makeWv('file:///x/data/genui-apps/b1/index.html?poloCard=b1-canvas-0', 0, 0))
    const otherApp = asProbeEl(makeWv('file:///x/data/genui-apps/zz/index.html', 500, 400))
    expect(carrierProbe(docOf([otherApp, inlineHidden, tabZero]), '/genui-apps/b1/index.html')).toEqual({ width: 0, height: 0, visible: false })
  })
})

// ------------------------------------------------------------------ index.html 挪走与还原（M8）

describe('genuiIndexPath / moveIndexHtmlAway / restoreIndexHtml（APPNAME-08 + pending-restore）', () => {
  test('挪走 → 原位缺席、备份在场、pending-restore 落盘 → 还原 → 原位回来且 pending 清掉', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-test-'))
    try {
      const indexPath = join(dir, 'index.html')
      writeFileSync(indexPath, '<html>app</html>', { mode: 0o600 })
      expect(indexHtmlPresent(indexPath)).toBe(true)
      const moved = moveIndexHtmlAway(indexPath, 'away-1')
      expect(moved).not.toBeNull()
      expect(indexHtmlPresent(indexPath)).toBe(false)
      expect(indexHtmlPresent(moved!.saved_path)).toBe(true)
      // M8：挪之前先写 pending-restore.json（Ctrl-C 遗留可还原）。
      expect(readPendingRestore(indexPath)?.saved_path).toBe(moved!.saved_path)
      const restored = restoreIndexHtml(moved!.saved_path, indexPath)
      expect(restored.ok).toBe(true)
      expect(indexHtmlPresent(indexPath)).toBe(true)
      expect(indexHtmlPresent(moved!.saved_path)).toBe(false)
      clearPendingRestore(indexPath)
      expect(readPendingRestore(indexPath)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('翻转 T:347（M8）：原位被产品重建时不再静默 false——删掉自己的备份、ok=true 带说明', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-test-'))
    try {
      const indexPath = join(dir, 'index.html')
      writeFileSync(indexPath, '<html>app</html>', { mode: 0o600 })
      const moved = moveIndexHtmlAway(indexPath, 'away-2')!
      // 原位被重建（产品重写了 index.html）。
      writeFileSync(indexPath, '<html>rebuilt</html>', { mode: 0o600 })
      const outcome = restoreIndexHtml(moved.saved_path, indexPath)
      expect(outcome.ok).toBe(true)
      expect(outcome.note).toBe('target_rebuilt_backup_removed')
      // 我们的备份已清掉，产品重建的在原位。
      expect(indexHtmlPresent(moved.saved_path)).toBe(false)
      expect(indexHtmlPresent(indexPath)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('备份丢了：目标在 → ok（无需还原）；目标也不在 → not ok（文件丢了，结果里如实报）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-test-'))
    try {
      const indexPath = join(dir, 'index.html')
      writeFileSync(indexPath, '<html>app</html>', { mode: 0o600 })
      expect(restoreIndexHtml(join(dir, 'nope'), indexPath).ok).toBe(true)
      expect(restoreIndexHtml(join(dir, 'nope'), join(dir, 'target')).ok).toBe(false)
      expect(moveIndexHtmlAway(join(dir, 'missing.html'), 'away-3')).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('Ctrl-C 遗留复现：挪走后不还原 → restoreFromPending 照 pending-restore 修回并清记录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-test-'))
    try {
      const indexPath = join(dir, 'index.html')
      writeFileSync(indexPath, '<html>app</html>', { mode: 0o600 })
      const moved = moveIndexHtmlAway(indexPath, 'away-4')!
      expect(indexHtmlPresent(indexPath)).toBe(false)
      // 模拟进程被杀：只留下 pending-restore 与 .away 文件。
      const repaired = restoreFromPending(indexPath)
      expect(repaired.ok).toBe(true)
      expect(repaired.record?.saved_path).toBe(moved.saved_path)
      expect(indexHtmlPresent(indexPath)).toBe(true)
      expect(indexHtmlPresent(moved.saved_path)).toBe(false)
      expect(readPendingRestore(indexPath)).toBeNull()
      // 没有记录时是 no-op。
      expect(restoreFromPending(indexPath).note).toBe('no_pending_record')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('pending-restore 路径在应用目录自身（与应用同级）', () => {
    expect(pendingRestorePath('/i/data/genui-apps/app-9/index.html')).toBe('/i/data/genui-apps/app-9/pending-restore.json')
  })
})

// ------------------------------------------------------------------ conclude-space 映射

describe('judgeSpaceScenario / mapSpaceConclusions（六场景映射，分段三态）', () => {
  const goodSetup: NonNullable<SpaceConcludeInputs['setup']> = {
    status: 'ok',
    app_a: { app_id: 'a1', title: '加法计算器', saved_local: true, local_item_id: 'gen-ui-app-a1', local_item_label: '加法计算器' },
    app_b: { app_id: 'b1', title: 'BMI 计算器', saved_space: true, myapps_row_id: 'row-b', myapps_row_name: 'BMI 计算器' },
  }
  const goodReading = {
    my_apps: { present: true, loading: false, error: false, title: SPACE_LABELS.myAppsTitle, count_badge: '2', subtitle: SPACE_LABELS.subtitleEnterprise },
    counts: { local: 1, space: 1 },
    local_items: [{ testid: 'home-myapp-local-gen-ui-app-a1', label: '加法计算器', badge_local: true, buttons: [] }],
    space_rows: [{ identity_key: 'row-b', name: 'BMI 计算器', badge_saved: true, publish_state: SPACE_LABELS.badgeUnpublished, buttons: [{ testid: 'home-myapp-publish-row-b' }] }],
    directory: { title: SPACE_LABELS.directoryTitle, rows: [] },
    forbidden_scan: { read_ok: true, section_present: true, matches: [] as Array<{ word: string; context: string }> },
    forbidden_word_matches: [] as Array<{ word: string; context: string }>,
  }
  const goodHome: NonNullable<SpaceConcludeInputs['home']> = {
    status: 'ok',
    reading: goodReading,
    all_apps: { entry_found: true, page_title: SPACE_LABELS.allAppsEntry },
    local_open: { passed: true },
    local_remove: { passed: true, count_before: '2', count_after: '1' },
    publish: { passed: true, toast: '已发布到本空间的应用目录。', badge_after: SPACE_LABELS.badgePublished, directory_contains: true },
    withdraw: { passed: true, toast: '已撤回发布', badge_after: SPACE_LABELS.badgeUnpublished, directory_contains: false },
    save_failure: { status: 'ok', text: '无法将此应用打包保存。', verdict: classifySaveFailureText('无法将此应用打包保存。'), restore: { ok: true } },
  }
  const goodPersonal: NonNullable<SpaceConcludeInputs['personal']> = {
    status: 'ok',
    switch: { passed: true, current_label: '我的空间' },
    reading: {
      my_apps: { present: true, loading: false, error: false, title: SPACE_LABELS.myAppsTitle, count_badge: '2', subtitle: SPACE_LABELS.subtitlePersonal },
      counts: { local: 1, space: 1 },
      space_rows: [{ buttons: [{ testid: 'home-myapp-delete-p' }] }],
    },
    local_open: { passed: true },
    local_remove: { passed: true },
  }
  // 真实接线形状：两步判定由 judgeMemberPhaseVerdicts 用 setup 基线组装（goodSetup 的名字与
  // member 读数一致；基线 [] = 全新空间）。
  const goodMemberReads = {
    baseline: [] as string[] | null,
    before: { rows: [] as string[], read_ok: true },
    after: { rows: ['BMI 计算器'], read_ok: true },
    unpublished_name: 'BMI 计算器',
    local_name: '加法计算器',
  }
  const goodMemberVerdicts = () => judgeMemberPhaseVerdicts({ ...goodMemberReads, directory_baseline: goodMemberReads.baseline, space_label_ok: true })
  const goodMember: NonNullable<SpaceConcludeInputs['member']> = {
    status: 'ok',
    before_publish: { ...goodMemberVerdicts().before, directory: goodMemberReads.before.rows },
    after_publish: { ...goodMemberVerdicts().after, directory: goodMemberReads.after.rows },
  }
  const goodInputs: SpaceConcludeInputs = { setup: goodSetup, home: goodHome, personal: goodPersonal, member: goodMember }

  test('全齐的正向输入：六个场景全过，且 evidence 都指向各阶段文件', () => {
    const conclusions = mapSpaceConclusions(goodInputs)
    expect(Object.keys(conclusions).sort()).toEqual(['APPNAME-02', 'APPNAME-03', 'APPNAME-05', 'APPNAME-06', 'APPNAME-08', 'APPNAME-09'])
    for (const id of ['APPNAME-02', 'APPNAME-03', 'APPNAME-05', 'APPNAME-06', 'APPNAME-08', 'APPNAME-09']) {
      expect(conclusions[id]!.status).toBe('passed')
      expect(conclusions[id]!.evidence.length).toBeGreaterThan(0)
    }
  })

  test('APPNAME-02（M1）：两行标记必须与 setup 事实一致且按 id 绑定本轮', () => {
    // 正例在「全过」里覆盖。标记缺失 → failed。
    const missingBadge = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, local_items: [{ ...goodReading.local_items[0]!, badge_local: false }] } },
    })
    expect(missingBadge.status).toBe('failed')
    expect(missingBadge.observed).toContain('仅本机标记=缺')
    // 负输入复现旧行为：只查两类非空时，与本轮无关的行也能过——现在 setup 事实缺失 → not_run。
    const noSetupFacts = judgeSpaceScenario('APPNAME-02', { home: goodHome })
    expect(noSetupFacts.status).toBe('not_run')
    expect(noSetupFacts.observed).toContain('标记无法绑定本轮')
    // 本轮 A/B 没找到且 setup 记录了 id（N11）→ not_run，不按名字凑绑定。
    const itemMissingIdRecorded = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, local_items: [], space_rows: [] } },
    })
    expect(itemMissingIdRecorded.status).toBe('not_run')
    expect(itemMissingIdRecorded.observed).toContain('不按名字凑绑定')
    // setup 没记录 B 的行 id（row-facts 失败）且行不在：唯一名兜底落空 → failed（读数与 setup 矛盾）；
    // A 的本机项仍按 id 命中。
    const itemMissingBRow = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      setup: { ...goodSetup, app_b: { ...goodSetup.app_b!, myapps_row_id: null } },
      home: { ...goodHome, reading: { ...goodReading, space_rows: [] } },
    })
    expect(itemMissingBRow.status).toBe('failed')
    expect(itemMissingBRow.observed).toContain('没找到')
    // 同名行歧义（setup 没记录行 id，同名行 >1）→ not_run（绑定到哪一行说不清）；id 命中时不算歧义。
    const ambiguous = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      setup: { ...goodSetup, app_b: { ...goodSetup.app_b!, myapps_row_id: null } },
      home: { ...goodHome, reading: { ...goodReading, space_rows: [goodReading.space_rows[0]!, { ...goodReading.space_rows[0]!, identity_key: 'row-b2' }] } },
    })
    expect(ambiguous.status).toBe('not_run')
    expect(ambiguous.observed).toContain('歧义')
    // N11：id 有记录但没命中（本机项 id 失配）→ not_run，不按名字凑绑定。
    const idMissed = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, local_items: [] } },
    })
    expect(idMissed.status).toBe('not_run')
    expect(idMissed.observed).toContain('不按名字凑绑定')
    // N10：分区 loading/error/present=false → not_run，不判 failed。
    const loading = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, my_apps: { ...goodReading.my_apps, loading: true } } },
    })
    expect(loading.status).toBe('not_run')
    expect(loading.observed).toContain('读数不可信')
    // 计数与标题错仍 failed；home 缺席 not_run。
    const badCount = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, my_apps: { ...goodReading.my_apps, count_badge: '9' } } },
    })
    expect(badCount.status).toBe('failed')
    const badTitle = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, my_apps: { ...goodReading.my_apps, title: '画布应用' } } },
    })
    expect(badTitle.status).toBe('failed')
    expect(judgeSpaceScenario('APPNAME-02', {}).status).toBe('not_run')
  })

  test('APPNAME-02（H2）：home 结果与本次 setup 绑定失败 → not_run（旧遗留文件不判题）', () => {
    const stale = judgeSpaceScenario('APPNAME-02', {
      ...goodInputs,
      home: { ...goodHome, binding: { ok: false, problems: ['result.generated_at（…）早于 setup.saved_at（…）：旧轮次/旧构建的遗留结果'] } },
    })
    expect(stale.status).toBe('not_run')
    expect(stale.observed).toContain('绑定失败')
  })

  test('APPNAME-03（M5）：旧说法扫描限定「我的应用」分区——分区读失败 not_run、分区不在 not_applicable', () => {
    const scanFail = judgeSpaceScenario('APPNAME-03', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, forbidden_scan: { read_ok: false, section_present: false, matches: [] } } },
    })
    expect(scanFail.status).toBe('not_run')
    const sectionAbsent = judgeSpaceScenario('APPNAME-03', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, forbidden_scan: { read_ok: true, section_present: false, matches: [] } }, all_apps: { entry_found: false, page_title: null } },
    })
    expect(sectionAbsent.status).toBe('not_applicable_on_this_build')
    const dirty = judgeSpaceScenario('APPNAME-03', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, forbidden_scan: { read_ok: true, section_present: true, matches: [{ word: '画布', context: '调整画布宽度' }] } } },
    })
    expect(dirty.status).toBe('failed')
    const wrongTitle = judgeSpaceScenario('APPNAME-03', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, directory: { title: '画布', rows: [] } } },
    })
    expect(wrongTitle.status).toBe('failed')
    // N4：绑定失败先于一切段判定——连标题错（本应 failed）也不成立。
    const stale = judgeSpaceScenario('APPNAME-03', {
      ...goodInputs,
      home: { ...goodHome, binding: { ok: false, problems: ['result.repo_head 与 setup 不一致'] }, reading: { ...goodReading, directory: { title: '画布', rows: [] } } },
    })
    expect(stale.status).toBe('not_run')
    expect(stale.observed).toContain('绑定失败先于一切段判定')
    // 入口缺失 → not_applicable（标题与扫描都干净时）。
    const absent = judgeSpaceScenario('APPNAME-03', {
      ...goodInputs,
      home: { ...goodHome, all_apps: { entry_found: false, page_title: null } },
    })
    expect(absent.status).toBe('not_applicable_on_this_build')
  })

  test('APPNAME-05：四步任一没过就 failed；服务端 5xx / 环境受阻 → not_run（翻转 T:249-253）', () => {
    const inputs: SpaceConcludeInputs = { ...goodInputs, home: { ...goodHome, withdraw: { passed: false, toast: null, badge_after: SPACE_LABELS.badgePublished, directory_contains: true } } }
    expect(judgeSpaceScenario('APPNAME-05', inputs).status).toBe('failed')
    expect(judgeSpaceScenario('APPNAME-05', {}).status).toBe('not_run')
    // 翻转（N6）：toast「无法发布」只是旁证（service_error），没有带状态的证据（diag/超时）
    // 时不翻 not_run——按产品失败记 failed，提示原文入档。
    const serviceBlocked = judgeSpaceScenario('APPNAME-05', {
      ...goodInputs,
      home: { ...goodHome, publish: { passed: false, toast: '无法发布「BMI 计算器」操作失败，请重试。', badge_after: null, directory_contains: false, service_error: true }, withdraw: { passed: false, not_run: true, code: 'PUBLISH_FAILED_WITHDRAW_SKIPPED' } },
    })
    expect(serviceBlocked.status).toBe('failed')
    expect(serviceBlocked.observed).toContain('本机打开=通过')
    expect(serviceBlocked.observed).toContain('无法发布')
    // 翻转（H4）：客户端暴露 HTTP 5xx（env_blocked）→ not_run，不再 failed。
    const envBlocked = judgeSpaceScenario('APPNAME-05', {
      ...goodInputs,
      home: { ...goodHome, publish: { passed: false, toast: 'HTTP 502 from admin', badge_after: null, directory_contains: false, service_error: true, env_blocked: true } },
    })
    expect(envBlocked.status).toBe('not_run')
    // 产品性发布失败（无环境信号）→ failed，提示原文入档。
    const productFail = judgeSpaceScenario('APPNAME-05', {
      ...goodInputs,
      home: { ...goodHome, publish: { passed: false, toast: '发布校验不通过', badge_after: null, directory_contains: false }, withdraw: { passed: false, not_run: true, code: 'PUBLISH_FAILED_WITHDRAW_SKIPPED' } },
    })
    expect(productFail.status).toBe('failed')
    // 打开证据缺失（M3）→ 该段 not_run。
    const openNotRun = judgeSpaceScenario('APPNAME-05', {
      ...goodInputs,
      home: { ...goodHome, local_open: { passed: false, not_run: true, code: 'LOCAL_OPEN_NO_NEW_TARGET' } },
    })
    expect(openNotRun.status).toBe('not_run')
    expect(openNotRun.observed).toContain('LOCAL_OPEN_NO_NEW_TARGET')
    // N4：绑定失败先于一切段判定（本应 failed 的发布失败也不成立）。
    const stale = judgeSpaceScenario('APPNAME-05', {
      ...goodInputs,
      home: { ...goodHome, binding: { ok: false, problems: ['result.generated_at 早于 setup.saved_at：旧轮次遗留'] }, publish: { passed: false, toast: '发布校验不通过' } },
    })
    expect(stale.status).toBe('not_run')
    expect(stale.observed).toContain('绑定失败先于一切段判定')
  })

  test('APPNAME-06（H1/N9/N10）：拆三段——402 原因（含实际缺失文件）到达结论；副标题不被绑定门控压住', () => {
    // 负输入复现本环境报法：personal.status = setup_not_run_credit_402、0 行 → 旧行为 passed。
    const blockedPersonal: SpaceConcludeInputs = {
      ...goodInputs,
      personal: {
        status: 'setup_not_run_credit_402',
        // R5：CLI 产出一定带 binding（402 路径 personal/state.json 没生成 → 绑定失败先门控入口段）。
        binding: { ok: false, problems: ['personal/state.json 缺失（读不到或形状不对），绑定无从校验——对应场景按旧遗留处理记 not_run'] },
        switch: { passed: true, current_label: '我的空间' },
        reading: { my_apps: { present: true, loading: false, error: false, title: SPACE_LABELS.myAppsTitle, count_badge: '0', subtitle: SPACE_LABELS.subtitlePersonal }, counts: { local: 0, space: 0 }, space_rows: [] },
      },
    }
    const verdict = judgeSpaceScenario('APPNAME-06', blockedPersonal)
    expect(verdict.status).toBe('not_run')
    // 翻转 T:651-663（N9a）：绑定门控的文字里追加 402 的环境原因（否则是死代码），并写明
    // 实际缺失的文件（personal/state.json）。
    expect(verdict.observed).toContain('POLO_INSUFFICIENT_CREDIT')
    expect(verdict.observed).toContain('personal/state.json')
    expect(verdict.observed).toContain('原因：personal 阶段 status=setup_not_run_credit_402')
    // N9b：personal 带绑定失败时副标题段照判（副标题错 → failed，不被门控压成 not_run）。
    const subtitleWrong = judgeSpaceScenario('APPNAME-06', {
      ...goodInputs,
      personal: {
        ...goodPersonal,
        binding: { ok: false, problems: ['result.generated_at 早于 setup.saved_at'] },
        reading: { ...goodPersonal.reading!, my_apps: { ...goodPersonal.reading!.my_apps, subtitle: SPACE_LABELS.subtitleEnterprise } },
      },
    })
    expect(subtitleWrong.status).toBe('failed')
    expect(subtitleWrong.observed).toContain('个人副标题')
    expect(subtitleWrong.observed).toContain('不影响副标题判读')
    // N9b 对照：绑定失败时副标题正确 → 副标题段 passed，只有入口段被门控成 not_run。
    const subtitleOk = judgeSpaceScenario('APPNAME-06', {
      ...goodInputs,
      personal: { ...goodPersonal, binding: { ok: false, problems: ['result.repo_head 与 setup 不一致'] } },
    })
    expect(subtitleOk.status).toBe('not_run')
    expect(subtitleOk.observed).toContain('个人副标题：副标题=你在对话里做出来的应用。')
    expect(subtitleOk.observed).toContain('绑定失败')
    // R6：home 绑定失败时企业段也 not_run（绑定先于一切段判定；个人副标题段不受牵连）。
    const homeStale = judgeSpaceScenario('APPNAME-06', {
      ...goodInputs,
      home: { ...goodHome, binding: { ok: false, problems: ['result.generated_at 早于 setup.saved_at'] } },
    })
    expect(homeStale.status).toBe('not_run')
    expect(homeStale.observed).toContain('企业段：绑定失败先于一切段判定')
    expect(homeStale.observed).toContain('个人副标题：副标题=你在对话里做出来的应用。')
    // 切换没成功 → 个人两段 not_run。
    const switchFailed = judgeSpaceScenario('APPNAME-06', {
      ...goodInputs,
      personal: { ...goodPersonal, switch: { passed: false, current_label: null } },
    })
    expect(switchFailed.status).toBe('not_run')
    // 个人半边整体缺席 → not_run。
    expect(judgeSpaceScenario('APPNAME-06', { home: goodHome }).status).toBe('not_run')
    // 企业段失败 → failed（不受个人段影响）。
    const enterpriseFail = judgeSpaceScenario('APPNAME-06', {
      ...goodInputs,
      home: { ...goodHome, reading: { ...goodReading, my_apps: { ...goodReading.my_apps, subtitle: SPACE_LABELS.subtitlePersonal } } },
    })
    expect(enterpriseFail.status).toBe('failed')
    // 个人出现发布入口 → failed。
    const personalPublish = judgeSpaceScenario('APPNAME-06', {
      ...goodInputs,
      personal: { ...goodPersonal, reading: { ...goodPersonal.reading!, space_rows: [{ buttons: [{ testid: 'home-myapp-publish-p' }] }] } },
    })
    expect(personalPublish.status).toBe('failed')
  })

  test('APPNAME-08：没触发（not_run 原因入档）→ not_run；旧文案 → failed；文件没还原 → not_run', () => {
    const notTriggered = judgeSpaceScenario('APPNAME-08', { home: { ...goodHome, save_failure: { status: 'not_run', text: '按钮已是已保存态' } } })
    expect(notTriggered.status).toBe('not_run')
    expect(notTriggered.observed).toContain('已保存态')
    const oldText = judgeSpaceScenario('APPNAME-08', { home: { ...goodHome, save_failure: { status: 'ok', text: '固定失败', verdict: classifySaveFailureText('固定失败'), restore: { ok: true } } } })
    expect(oldText.status).toBe('failed')
    const restoreFailed = judgeSpaceScenario('APPNAME-08', {
      home: { ...goodHome, save_failure: { status: 'ok', text: '无法将此应用打包保存。', verdict: classifySaveFailureText('无法将此应用打包保存。'), restore: { ok: false, note: 'backup_missing' } } },
    })
    expect(restoreFailed.status).toBe('not_run')
    expect(restoreFailed.observed).toContain('没还原成功')
    expect(judgeSpaceScenario('APPNAME-08', { home: { ...goodHome, save_failure: undefined } }).status).toBe('not_run')
    // N4：绑定失败先于一切段判定（08 之前完全不校验，是漏检）——旧文案命中也按遗留处理。
    const stale = judgeSpaceScenario('APPNAME-08', {
      home: { ...goodHome, binding: { ok: false, problems: ['result.generated_at 早于 setup.saved_at'] }, save_failure: { status: 'ok', text: '固定失败', verdict: classifySaveFailureText('固定失败'), restore: { ok: true } } },
    })
    expect(stale.status).toBe('not_run')
    expect(stale.observed).toContain('绑定失败先于一切段判定')
  })

  test('APPNAME-09（N8/N6）：泄漏优先于 after 缺失 → failed；环境受阻只认带状态证据；toast 旁证不降级', () => {
    // 两步缺一（before 干净）→ not_run。
    expect(judgeSpaceScenario('APPNAME-09', { member: { status: 'ok', before_publish: goodMember.before_publish } }).status).toBe('not_run')
    // N8：泄漏（before failed）+ after 缺失 → 直接 failed（缺 after 不把已发生的泄漏降级）。
    // 组装用 judgeMemberPhaseVerdicts 的真实接线形状（CLI 产出：唯一名 + setup 基线）。
    const leakedVerdicts = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: { rows: ['分发的应用', 'BMI 计算器 · k7f2'], read_ok: true },
      after: null,
      unpublished_name: 'BMI 计算器 · k7f2',
      local_name: '加法计算器 · k7f2',
      space_label_ok: true,
    })
    const leakAfterMissing = judgeSpaceScenario('APPNAME-09', {
      member: { status: 'ok', before_publish: { ...leakedVerdicts.before, directory: ['BMI 计算器 · k7f2'] } },
    })
    expect(leakAfterMissing.status).toBe('failed')
    expect(leakAfterMissing.observed).toContain('after 读数缺失')
    // 两步都在、发布被服务端挡（带状态证据 env_blocked）、after 不可见 → not_run（不是 failed）。
    const blockedVerdicts = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: { rows: [], read_ok: true },
      after: { rows: [], read_ok: true },
      unpublished_name: 'BMI 计算器',
      local_name: '加法计算器',
      space_label_ok: true,
    })
    const blockedWithAfter = judgeSpaceScenario('APPNAME-09', {
      member: {
        status: 'ok',
        publish: { passed: false, env_blocked: true, toast: '无法发布「BMI 计算器」操作失败，请重试。' },
        before_publish: { ...blockedVerdicts.before, directory: [] },
        after_publish: { ...blockedVerdicts.after, directory: [] },
      },
    })
    expect(blockedWithAfter.status).toBe('not_run')
    expect(blockedWithAfter.observed).toContain('发布生效面被服务端挡住')
    // 负输入复现旧行为：泄漏 + 发布受阻曾经整场 not_run（掩盖违规）——现在必须 failed。
    const leakMasked = judgeSpaceScenario('APPNAME-09', {
      member: {
        status: 'ok',
        publish: { passed: false, env_blocked: true, toast: '无法发布「BMI 计算器」操作失败，请重试。' },
        before_publish: { ...leakedVerdicts.before, directory: ['BMI 计算器 · k7f2'] },
        after_publish: goodMember.after_publish,
      },
    })
    expect(leakMasked.status).toBe('failed')
    // N6 翻转：toast「无法发布」只是旁证（service_error），没有带状态证据时 after 不可见 → failed。
    const toastOnly = judgeSpaceScenario('APPNAME-09', {
      member: {
        status: 'ok',
        publish: { passed: false, service_error: true, toast: '无法发布「BMI 计算器」操作失败，请重试。' },
        before_publish: { ...blockedVerdicts.before, directory: [] },
        after_publish: { ...blockedVerdicts.after, directory: [] },
      },
    })
    expect(toastOnly.status).toBe('failed')
    // 目录读失败 → not_run。
    const readFailVerdicts = judgeMemberPhaseVerdicts({
      directory_baseline: [],
      before: { rows: [], read_ok: false },
      after: { rows: [], read_ok: true },
      unpublished_name: 'BMI 计算器',
      local_name: '加法计算器',
      space_label_ok: true,
    })
    const readFail = judgeSpaceScenario('APPNAME-09', {
      member: {
        status: 'ok',
        before_publish: { ...readFailVerdicts.before, directory: [] },
        after_publish: goodMember.after_publish,
      },
    })
    expect(readFail.status).toBe('not_run')
  })

  test('未知场景 → not_run（判定表没有的 id 不乱判）', () => {
    expect(judgeSpaceScenario('APPNAME-99', {}).status).toBe('not_run')
  })
})

// ------------------------------------------------------------------ 组装层纯函数（复审要求抽出的接线逻辑）

describe('buildSpaceRowStep（N6/N7：发布/撤回步组装，toast 仅旁证、delta 传导、TIMEOUT 环境化）', () => {
  const passAction = { passed: true, toast: '「BMI 计算器」已发布到本空间的应用目录。', badge_after: '已发布' }
  const deltaOk = { status: 'passed' as const, passed: true, observed: '多了（入目录）' }
  test('正例：动作过 + delta 过 → passed，无 not_run/env 标记', () => {
    const step = buildSpaceRowStep('publish', passAction, deltaOk, { diag_hits: [] })
    expect(step.passed).toBe(true)
    expect(step.not_run).toBe(false)
    expect(step.env_blocked).toBeUndefined()
    expect(step.code).toBeUndefined()
  })
  test('N7：delta not_run 传导到步级（not_run=true），delta.code 提到步级 code', () => {
    const step = buildSpaceRowStep('withdraw', { passed: true, toast: '已撤回', badge_after: '未发布' }, { status: 'not_run', passed: false, observed: '目录分区读数失败', code: 'DIRECTORY_READ_FAILED' }, { diag_hits: [] })
    expect(step.passed).toBe(false)
    expect(step.not_run).toBe(true)
    expect(step.code).toBe('DIRECTORY_READ_FAILED')
    expect(step.env_blocked).toBeUndefined()
  })
  test('N6：diag 命中（myapps 500 / 白名单 errorCode）→ env_blocked + not_run，证据带 status/errorCode', () => {
    const hit500 = { ts: '2026-12-12T19:41:24.060Z', event: 'admin_request_failed', method: 'POST', path: '/api/x/my-apps/y/publish', status: 500, error_code: 'myapps_service_unavailable' }
    const step = buildSpaceRowStep('publish', { passed: false, toast: '无法发布「BMI 计算器」操作失败，请重试。', badge_after: null }, deltaOk, { diag_hits: [hit500] })
    expect(step.not_run).toBe(true)
    expect(step.env_blocked).toBe(true)
    expect(step.env_evidence?.join('\n')).toContain('myapps_service_unavailable')
    const hit401 = { ts: '2026-12-12T19:41:00.000Z', event: 'admin_request_failed', method: 'GET', path: '/api/x', status: 401, error_code: 'pprompt_signin_required' }
    const step401 = buildSpaceRowStep('withdraw', { passed: false, toast: null, badge_after: null }, deltaOk, { diag_hits: [hit401] })
    expect(step401.not_run).toBe(true)
    expect(step401.env_blocked).toBe(true)
  })
  test('N6：toast「无法发布」单独出现（无 diag/超时）→ 不翻 not_run，按产品失败 failed；toast 记为旁证', () => {
    const step = buildSpaceRowStep('publish', { passed: false, toast: '无法发布「BMI 计算器」操作失败，请重试。', badge_after: null }, deltaOk, { diag_hits: [] })
    expect(step.passed).toBe(false)
    expect(step.not_run).toBe(false)
    expect(step.env_blocked).toBeUndefined()
    expect(step.service_error).toBe(true)
  })
  test('R4：步骤抛错三分——传输类 → 环境受阻；等待超时只有 diag 命中才环境，否则证据不足 not_run；其余 failed', () => {
    // 传输类（CDP WebSocket 已关闭 / CDP 未连接）→ 环境受阻（R4 指出的误失败路径）。
    const transport = buildSpaceRowStep('publish', { passed: false, toast: null, badge_after: null }, deltaOk, { diag_hits: [], step_error: 'CDP WebSocket 已关闭' })
    expect(transport.not_run).toBe(true)
    expect(transport.env_blocked).toBe(true)
    expect(transport.env_evidence?.join('\n')).toContain('传输类，按环境')
    const transport2 = buildSpaceRowStep('withdraw', { passed: false, toast: null, badge_after: null }, deltaOk, { diag_hits: [], step_error: 'CDP 未连接，无法发送 Runtime.evaluate' })
    expect(transport2.not_run).toBe(true)
    expect(transport2.env_blocked).toBe(true)
    // 等待超时 + diag 命中 → 环境。
    const hit = { ts: 't', event: 'admin_request_failed', method: 'POST', path: '/api/x/my-apps/y/publish', status: 500, error_code: 'myapps_service_unavailable' }
    const timeoutWithDiag = buildSpaceRowStep('withdraw', { passed: false, toast: null, badge_after: null }, deltaOk, { diag_hits: [hit], step_error: '等待 发布徽标翻回未发布 超时（15000ms）' })
    expect(timeoutWithDiag.not_run).toBe(true)
    expect(timeoutWithDiag.env_blocked).toBe(true)
    // 等待超时无 diag → 证据不足 not_run，不贴环境标签（R4：等待超时反贴 PUBLISH_ENV_BLOCKED 的错位）。
    const timeoutNoDiag = buildSpaceRowStep('publish', { passed: false, toast: null, badge_after: null }, deltaOk, { diag_hits: [], step_error: '等待 可点击且未被遮挡的 home-myapp-publish-x 超时（15000ms）' })
    expect(timeoutNoDiag.not_run).toBe(true)
    expect(timeoutNoDiag.env_blocked).toBeUndefined()
    expect(timeoutNoDiag.code).toBe('STEP_TIMEOUT_EVIDENCE_INSUFFICIENT')
    // 非传输/非超时抛错 → 产品失败（STEP_ERROR）。
    const fatal = buildSpaceRowStep('publish', { passed: false, toast: null, badge_after: null }, deltaOk, { diag_hits: [], step_error: '页面求值失败（Runtime.evaluate）' })
    expect(fatal.passed).toBe(false)
    expect(fatal.not_run).toBe(false)
    expect(fatal.code).toBe('STEP_ERROR')
    expect(classifyStepError('CDP WebSocket 已关闭')).toBe('transport')
    expect(classifyStepError('等待 xx 超时（15000ms）')).toBe('timeout')
    expect(classifyStepError('输入框文字核对失败')).toBe('fatal')
  })
  test('R7：动作已过 + 窗口内另有 my-apps 500 → 仍 passed，不带 env_blocked/环境 code（不盖掉产品结论）', () => {
    const hit = { ts: 't', event: 'admin_request_failed', method: 'POST', path: '/api/x/my-apps/y/publish', status: 500, error_code: 'myapps_service_unavailable' }
    const step = buildSpaceRowStep('publish', passAction, deltaOk, { diag_hits: [hit] })
    expect(step.passed).toBe(true)
    expect(step.not_run).toBe(false)
    expect(step.env_blocked).toBeUndefined()
    expect(step.code).toBeUndefined()
  })
  test('deltaWaived：对照责任在别处（owner_publish / 回到起点撤回）时 delta 不参与判定', () => {
    const ownerPublishFail = buildSpaceRowStep('publish', { passed: false, toast: '无法发布「BMI 计算器」操作失败，请重试。', badge_after: null }, { status: 'not_run', passed: false, observed: '对照在成员侧', code: 'OWNER_PUBLISH' }, { diag_hits: [] }, { deltaWaived: true })
    expect(ownerPublishFail.passed).toBe(false)
    expect(ownerPublishFail.not_run).toBe(false)
    // 同一动作带 diag 500 → 环境受阻 not_run。
    const hit = { ts: 't', event: 'admin_request_failed', method: 'POST', path: '/api/x/my-apps/y/publish', status: 500, error_code: 'myapps_service_unavailable' }
    const ownerPublishEnv = buildSpaceRowStep('publish', { passed: false, toast: null, badge_after: null }, { status: 'not_run', passed: false, observed: '对照在成员侧', code: 'OWNER_PUBLISH' }, { diag_hits: [hit] }, { deltaWaived: true })
    expect(ownerPublishEnv.not_run).toBe(true)
    expect(ownerPublishEnv.env_blocked).toBe(true)
  })
})

describe('myAppsSectionReadOk（N10：分区 present/loading/error 门控）', () => {
  test('present 且不在加载/错误态 → 可信；任一异常 → 不可信（判 not_run 不判 failed）', () => {
    expect(myAppsSectionReadOk({ my_apps: { present: true, loading: false, error: false } })).toBe(true)
    expect(myAppsSectionReadOk({ my_apps: { present: true, loading: true, error: false } })).toBe(false)
    expect(myAppsSectionReadOk({ my_apps: { present: true, loading: false, error: true } })).toBe(false)
    expect(myAppsSectionReadOk({ my_apps: { present: false, loading: false, error: false } })).toBe(false)
    expect(myAppsSectionReadOk(null)).toBe(false)
    expect(myAppsSectionReadOk({})).toBe(false)
  })
})

describe('localItemTestId / expectedLocalTestIdOf（N1：本机项 id 与 DOM testid 的统一换算）', () => {
  test('state 记录的是本机项 id（gen-ui-app-<appId>），testid 带 home-myapp-local- 前缀', () => {
    expect(localItemTestId('gen-ui-app-app-mxkpaw5d-57b7ab4b')).toBe('home-myapp-local-gen-ui-app-app-mxkpaw5d-57b7ab4b')
    // 新 setup 形状 + 真实 home 读数（20261212-integration/space/home/result.json 的形状）：
    // state.app_a.local_item_id = gen-ui-app-app-mxkpaw5d-57b7ab4b，首页行 testid 恰好等于换算结果。
    const stateAppA = { app_id: 'app-mxkpaw5d-57b7ab4b', title: '', local_item_id: 'gen-ui-app-app-mxkpaw5d-57b7ab4b' }
    const homeRowTestid = 'home-myapp-local-gen-ui-app-app-mxkpaw5d-57b7ab4b'
    expect(expectedLocalTestIdOf(stateAppA)).toBe(homeRowTestid)
    const resolution = resolveByIdOrUniqueName(
      [{ testid: homeRowTestid, label: '加法计算器', badge_local: true, buttons: [] }],
      expectedLocalTestIdOf(stateAppA),
      stateAppA.title || null,
      (item) => item.testid,
      (item) => item.label,
    )
    expect(resolution.matched_by).toBe('id')
    expect(resolution.id_missed).toBe(false)
  })
  test('旧格式（没记录 local_item_id）从 appId 派生；缺失时 null', () => {
    expect(expectedLocalTestIdOf({ app_id: 'a1', local_item_id: null })).toBe('home-myapp-local-gen-ui-app-a1')
    expect(expectedLocalTestIdOf(null)).toBeNull()
  })
})

describe('stampGeneratedAt（N3：落盘那一刻刷新 generated_at，personal 内联 setup 不再时间倒挂）', () => {
  test('result.generated_at ≥ setup.saved_at（personal 内联 setup 的时间关系）', () => {
    const savedAt = new Date('2026-12-12T10:00:00.000Z')
    const binding = judgePhaseBinding(
      { saved_at: savedAt.toISOString(), repo_head: 'h', session_id: 's' },
      stampGeneratedAt({ generated_at: '2026-12-12T09:00:00.000Z' }),
    )
    // 时间戳打在落盘那一刻（≥ saved_at），阶段开头取的旧值被覆盖——不再「早于 saved_at」误判旧文件。
    expect(binding.ok).toBe(true)
    expect(binding.checked).toContain('generated_at')
    const stamped = stampGeneratedAt({ generated_at: '2026-12-12T09:00:00.000Z' })
    expect(new Date(stamped.generated_at!).getTime()).toBeGreaterThanOrEqual(savedAt.getTime())
  })
})

describe('findCardButtonByTitleAnchor（N5：排除标题为空时按结构判歧义，不点到另一张卡）', () => {
  test('真实形状（loadFailed）：B 卡渲染「此应用无法加载。」div 而非 webview，向上走到装下两张卡的容器 → 按两个设备保存按钮判 ambiguous 不点', () => {
    // 产品形态（GenUiAppCard loadFailed）：卡根 = 头部（标题 span + 动作按钮）+ loadFailed div。
    // A 卡已存本机（取消保存到本机）且有「保存到空间」；B 卡（目标标题）的「保存到空间」缺席
    //（已是保存态）——从 B 标题锚点向上会走出卡根、撞到装下两张卡的容器。
    const cardA = fakeEl('div', {}, [
      fakeEl('span', { text: '加法计算器 · k7f2' }),
      fakeEl('webview', {}),
      fakeEl('button', { text: '取消保存到本机' }),
      fakeEl('button', { text: '保存到空间' }),
    ])
    const cardB = fakeEl('div', {}, [
      fakeEl('span', { text: 'BMI 计算器 · k7f2' }),
      fakeEl('button', { text: '保存到本机' }),
      fakeEl('div', { text: '此应用无法加载。' }),
    ])
    const big = fakeEl('div', {}, [cardA, cardB])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(big, selector).map(asProbeEl) }
    const found = findCardButtonByTitleAnchor(doc, { cardTitle: 'BMI 计算器 · k7f2', buttonText: '保存到空间', excludeTitles: [], viewportHeight: 800 })
    expect(found).toEqual({ ambiguous: true })
  })
  test('单卡（卡根含自己的「保存到本机」+「保存到空间」）不受结构化约束影响 → 正常给坐标', () => {
    // 产品 B 卡根恰好有 1 个设备保存按钮——1 不算歧义（防误伤主形态）。
    const card = fakeEl('div', {}, [
      fakeEl('span', { text: 'BMI 计算器 · k7f2' }),
      fakeEl('webview', {}),
      fakeEl('button', { text: '保存到本机' }),
      fakeEl('button', { text: '保存到空间' }),
    ])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(fakeEl('div', {}, [card]), selector).map(asProbeEl) }
    const found = findCardButtonByTitleAnchor(doc, { cardTitle: 'BMI 计算器 · k7f2', buttonText: '保存到空间', excludeTitles: [], viewportHeight: 800 })
    expect(found).not.toBeNull()
    expect((found as { t: string }).t).toBe('保存到空间')
  })
})

describe('环境 errorCode 白名单与时间窗（N14：收窄环境信号，不把产品性 4xx 划成环境）', () => {
  test('白名单内的 errorCode 即环境（含 401 会话类）；白名单外的 4xx 不是', () => {
    expect(ENV_DIAG_ERROR_CODES).toContain('myapps_service_unavailable')
    expect(ENV_DIAG_ERROR_CODES).toContain('pprompt_signin_required')
    // R10：个人空间 402/积分类码入白名单（实测 POLO_INSUFFICIENT_CREDIT）。
    expect(ENV_DIAG_ERROR_CODES).toContain('POLO_INSUFFICIENT_CREDIT')
    expect(ENV_DIAG_ERROR_CODES).toContain('insufficient_credit')
    const credit402 = parseDiagFailureLine('{"ts":"2026-12-12T20:00:00.000Z","event":"admin_request_failed","method":"POST","pathTemplate":"/api/client/model","status":402,"errorCode":"POLO_INSUFFICIENT_CREDIT"}')!
    expect(isEnvClassDiagFailure(credit402)).toBe(true)
    const whitelisted401 = parseDiagFailureLine('{"ts":"2026-12-12T19:41:10.699Z","event":"admin_request_failed","method":"GET","pathTemplate":"/api/projects/:id/prompts","status":401,"errorCode":"pprompt_signin_required"}')!
    expect(isEnvClassDiagFailure(whitelisted401)).toBe(true)
    const product4xx = parseDiagFailureLine('{"ts":"2026-12-12T19:41:10.699Z","event":"admin_request_failed","method":"POST","pathTemplate":"/api/x/my-apps/y/publish","status":422,"errorCode":"validation_failed"}')!
    expect(isEnvClassDiagFailure(product4xx)).toBe(false)
    // 422 但 5xx 状态不存在——非白名单即 false；status≥500 始终环境。
    const productWith5xx = { ...product4xx, status: 502 }
    expect(isEnvClassDiagFailure(productWith5xx)).toBe(true)
  })
  test('会话 jsonl 扫描按步骤时间窗过滤（窗口外的合成消息不算本轮证据）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-jsonl-win-'))
    try {
      const path = join(dir, 'session.jsonl')
      writeFileSync(path, [
        '{"type":"assistant","message":{"model":"<synthetic>"},"ts":"2026-12-12T10:00:00.000Z"}',
        '{"type":"assistant","message":{"model":"<synthetic>"},"ts":"2026-12-12T19:41:05.000Z"}',
      ].join('\n'), { mode: 0o600 })
      const inWindow = scanSessionJsonlForApiErrors([path], { sinceIso: '2026-12-12T19:41:00.000Z', untilIso: '2026-12-12T19:42:00.000Z' })
      expect(inWindow.hits).toHaveLength(1)
      expect(inWindow.hits[0]!.ts).toBe('2026-12-12T19:41:05.000Z')
      const all = scanSessionJsonlForApiErrors([path])
      expect(all.hits).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ------------------------------------------------------------------ MyAppsReading 形状（读数投影与判定契约一致）

describe('MyAppsReading 投影形状（space_rows 的 identity_key / publish_state 进 conclude）', () => {
  test('judgePublishEntry 接 MyAppsReading 的 space_rows 原样', () => {
    const rows: MyAppsReading['space_rows'] = [
      { identity_key: 'app-1', name: 'BMI 计算器', badge_saved: true, publish_state: '未发布', buttons: [{ text: '发布到本空间', testid: 'home-myapp-publish-app-1' }] },
    ]
    expect(judgePublishEntry('enterprise', rows).status).toBe('passed')
  })
})

// ------------------------------------------------------------------ 假 DOM 小引擎（按真实顺序造 DOM，喂给页内探针）

interface FakeEl {
  tag: string
  attrs: Record<string, string>
  children: FakeEl[]
  parent: FakeEl | null
  rect: { width: number; height: number; top: number; bottom: number; x: number; y: number }
  text: string
  className?: string
}

const fakeEl = (tag: string, opts: Partial<Pick<FakeEl, 'attrs' | 'rect' | 'text' | 'className'>> = {}, children: FakeEl[] = []): FakeEl => {
  const node: FakeEl = {
    tag,
    attrs: opts.attrs ?? {},
    children,
    parent: null,
    rect: opts.rect ?? { width: 100, height: 40, top: 0, bottom: 40, x: 0, y: 0 },
    text: opts.text ?? '',
    className: opts.className,
  }
  for (const child of children) child.parent = node
  return node
}

const matchesPart = (node: FakeEl, part: string): boolean => {
  const attrSubstring = part.match(/^\[([^*=\]]+)\*="([^\]]*)"\]$/)
  if (attrSubstring) return (node.attrs[attrSubstring[1]!] ?? node.className ?? '').includes(attrSubstring[2]!)
  const attrValue = part.match(/^\[([^=\]]+)="([^\]]*)"\]$/)
  if (attrValue) return (node.attrs[attrValue[1]!] ?? null) === attrValue[2]
  const attrPresence = part.match(/^\[([^=\]]+)\]$/)
  if (attrPresence) return node.attrs[attrPresence[1]!] !== undefined
  return node.tag === part
}

const qsAllFake = (root: FakeEl, selector: string): FakeEl[] => {
  const out: FakeEl[] = []
  for (const compound of selector.split(',')) {
    const parts = compound.trim().split(/\s+/).filter((p) => p.length > 0)
    if (parts.length === 0) continue
    const walk = (node: FakeEl): void => {
      for (const child of node.children) {
        if (matchesPart(child, parts[parts.length - 1]!)) {
          // 检查祖先链是否依次满足前面的简单选择器（包含 root 自身作为合法祖先）。
          const ancestorsMatch = (cur: FakeEl, rest: string[]): boolean => {
            if (rest.length === 0) return true
            let up = cur.parent
            while (up) {
              if (matchesPart(up, rest[rest.length - 1]!) && ancestorsMatch(up, rest.slice(0, -1))) return true
              up = up.parent
            }
            return false
          }
          if (ancestorsMatch(child, parts.slice(0, -1))) out.push(child)
        }
        walk(child)
      }
    }
    walk(root)
  }
  return out
}

interface FakeProbeEl {
  querySelector(selector: string): FakeProbeEl | null
  querySelectorAll(selector: string): FakeProbeEl[]
  getBoundingClientRect(): { width: number; height: number; top: number; bottom: number; x: number; y: number }
  parentElement: FakeProbeEl | null
  readonly innerText: string
  readonly textContent: string
  getAttribute(name: string): string | null
  className?: string
}

const asProbeEl = (node: FakeEl): FakeProbeEl => {
  // 真实 DOM 的 textContent/innerText 聚合全部后代文字——假 DOM 也要这样聚合，
  // 否则「容器含两张卡标题」的判定测不出来。
  const aggregateText = (cur: FakeEl): string => cur.text + cur.children.map(aggregateText).join('')
  const probe: FakeProbeEl = {
    querySelector: (selector: string) => {
      const hit = qsAllFake(node, selector)[0]
      return hit ? asProbeEl(hit) : null
    },
    querySelectorAll: (selector: string) => qsAllFake(node, selector).map(asProbeEl),
    getBoundingClientRect: () => node.rect,
    parentElement: null,
    innerText: aggregateText(node),
    textContent: aggregateText(node),
    getAttribute: (name: string) => node.attrs[name] ?? null,
    className: node.className,
  }
  probe.parentElement = node.parent ? asProbeEl(node.parent) : null
  return probe
}

/** 复刻 2026-12-12 实测的真实顺序：第一个滚动区是左侧栏会话列表（含 session-row）。 */
function buildRealOrderDom(): FakeEl {
  const sidebarViewport = fakeEl('div', { attrs: { 'data-radix-scroll-area-viewport': '' }, text: '会话一 会话二' }, [
    fakeEl('div', { attrs: { 'data-testid': 'session-row' }, text: '会话一' }),
    fakeEl('div', { attrs: { 'data-testid': 'session-row' }, text: '会话二' }),
  ])
  const sidebar = fakeEl('div', {}, [sidebarViewport])
  const chatViewport = fakeEl('div', { attrs: { 'data-radix-scroll-area-viewport': '' }, text: '你好 好的，已生成应用' })
  const chatZone = fakeEl('div', { attrs: { 'data-focus-zone': 'chat' } }, [chatViewport])
  const mainPanel = fakeEl('div', { attrs: { 'data-testid': 'main-content-panel' } }, [chatZone])
  const settingsViewport = fakeEl('div', { attrs: { 'data-radix-scroll-area-viewport': '' }, text: '设置项' })
  const settingsSurface = fakeEl('div', { attrs: { 'data-global-settings-surface': '' } }, [settingsViewport])
  return fakeEl('div', {}, [sidebar, mainPanel, settingsSurface])
}

const chatCfg = { viewportSelector: '[data-focus-zone="chat"] [data-radix-scroll-area-viewport]', sessionRowSelector: '[data-testid="session-row"]', maxChars: 3000 }

describe('probeChatArea（实测事实一：聊天区滚动区的选择器）', () => {
  test('真实 DOM 顺序下：第一个滚动区是侧栏（含 session-row），探针必须选中 chat 焦点区那一个', () => {
    const doc = { querySelectorAll: (selector: string) => qsAllFake(buildRealOrderDom(), selector).map(asProbeEl) }
    const result = probeChatArea(doc, chatCfg)
    expect(result.read_ok).toBe(true)
    expect(result.matched).toBe(1)
    expect(result.visible).toBe(1)
    expect(result.clean).toBe(1)
    expect(result.text).toContain('已生成应用')
    expect(result.text).not.toContain('会话一')
  })
  test('两个可见聊天滚动区（构造出歧义）→ read_ok=false（读数失败）', () => {
    const second = fakeEl('div', { attrs: { 'data-focus-zone': 'chat' } }, [fakeEl('div', { attrs: { 'data-radix-scroll-area-viewport': '' }, text: '另一处' })])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(fakeEl('div', {}, [buildRealOrderDom(), second]), selector).map(asProbeEl) }
    const result = probeChatArea(doc, chatCfg)
    expect(result.read_ok).toBe(false)
    expect(result.clean).toBe(2)
    expect(result.text).toBeNull()
  })
  test('聊天滚动区含 session-row 后代（保险）→ 排除 → read_ok=false', () => {
    const dom = buildRealOrderDom()
    // 会话行混进聊天滚动区内部（说明这个滚动区其实是会话列表那一类容器）。
    const chatViewport = qsAllFake(dom, '[data-focus-zone="chat"] [data-radix-scroll-area-viewport]')[0]!
    chatViewport.children.push(fakeEl('div', { attrs: { 'data-testid': 'session-row' }, text: '误入的会话行' }))
    const doc = { querySelectorAll: (selector: string) => qsAllFake(dom, selector).map(asProbeEl) }
    const result = probeChatArea(doc, chatCfg)
    expect(result.read_ok).toBe(false)
    expect(result.clean).toBe(0)
  })
  test('隐藏（矩形为零）的聊天滚动区不算可见匹配', () => {
    const chatViewport = fakeEl('div', { attrs: { 'data-radix-scroll-area-viewport': '' }, text: '隐藏区', rect: { width: 0, height: 0, top: 0, bottom: 0, x: 0, y: 0 } })
    const dom = fakeEl('div', {}, [fakeEl('div', { attrs: { 'data-focus-zone': 'chat' } }, [chatViewport])])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(dom, selector).map(asProbeEl) }
    const result = probeChatArea(doc, chatCfg)
    expect(result.read_ok).toBe(false)
    expect(result.visible).toBe(0)
  })
})

describe('topbarTabsProbe（页签标识：topbar-tab 优先，旧类名兜底，全无 → 空数组）', () => {
  const cfg = { tabSelector: '[data-testid="topbar-tab"]', topbarSelector: '[data-testid="app-topbar"]', legacySelector: '[class*="group/tab"]' }
  test('新构建：data-tab-id（随机 webapp-<uuid>）/ data-app-id / data-active 驱动（014c1e1a6 发版事实）', () => {
    const topbar = fakeEl('div', { attrs: { 'data-testid': 'app-topbar' } }, [
      fakeEl('div', { attrs: { 'data-testid': 'topbar-tab', 'data-tab-id': 'webapp-4f2a90c1-7b21', 'data-app-id': 'gen-ui-app-b1', 'data-tab-type': 'webapp', 'data-active': 'true' }, text: 'BMI 计算器' }),
      fakeEl('div', { attrs: { 'data-testid': 'topbar-tab', 'data-tab-id': 'polo', 'data-tab-type': 'polo', 'data-active': 'false' }, text: 'Polo' }),
    ])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(topbar, selector).map(asProbeEl), querySelector: (selector: string) => {
      const hit = qsAllFake(topbar, selector)[0]
      return hit ? asProbeEl(hit) : null
    } }
    const tabs = topbarTabsProbe(doc, cfg)
    expect(tabs).toHaveLength(2)
    // R3：app_id 读取有断言（应用页签的稳定标识是 data-app-id，不是随机的 data-tab-id）。
    expect(tabs[0]).toMatchObject({ tab_id: 'webapp-4f2a90c1-7b21', app_id: 'gen-ui-app-b1', active: true, source: 'topbar-tab' })
    expect(tabs[1]!.active).toBe(false)
    expect(tabs[1]!.app_id).toBeNull()
  })
  test('旧构建兜底：活跃判定要 client-material-card 与 shadow-minimal 双信号（单类名不算）', () => {
    const topbar = fakeEl('div', { attrs: { 'data-testid': 'app-topbar' } }, [
      fakeEl('div', { className: 'group/tab bg-background shadow-minimal client-material-card', text: '项目' }),
      fakeEl('div', { className: 'group/tab client-material-fg-hover', text: 'Polo' }),
    ])
    const docRoot = fakeEl('div', {}, [topbar])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(docRoot, selector).map(asProbeEl), querySelector: (selector: string) => {
      const hit = qsAllFake(docRoot, selector)[0]
      return hit ? asProbeEl(hit) : null
    } }
    const tabs = topbarTabsProbe(doc, cfg)
    expect(tabs).toHaveLength(2)
    expect(tabs[0]!.active).toBe(true)
    expect(tabs[0]!.source).toBe('legacy-class')
    expect(tabs[1]!.active).toBe(false)
  })
  test('两者都读不到 → 空数组（调用方记「构建不带页签标识」）', () => {
    const doc = { querySelectorAll: () => [], querySelector: () => null }
    expect(topbarTabsProbe(doc, cfg)).toEqual([])
  })
})

describe('findCardButtonByTitleAnchor（M6：卡片按钮按标题圈定 + 排除另一张卡）', () => {
  const makeCard = (title: string, withButton: string | null): FakeEl => {
    const children: FakeEl[] = [fakeEl('span', { text: title })]
    if (withButton) children.push(fakeEl('button', { text: withButton }))
    return fakeEl('div', {}, children)
  }
  const cfg = (excludeTitles: string[]) => ({ cardTitle: 'BMI 计算器', buttonText: '保存到空间', excludeTitles, viewportHeight: 800 })
  test('正例：容器只含 B 标题 → 给出按钮坐标', () => {
    const card = makeCard('BMI 计算器', '保存到空间')
    const doc = { querySelectorAll: (selector: string) => qsAllFake(fakeEl('div', {}, [card]), selector).map(asProbeEl) }
    const found = findCardButtonByTitleAnchor(doc, cfg(['加法计算器']))
    expect(found).not.toBeNull()
    expect(found).not.toEqual({ ambiguous: true })
    expect((found as { t: string }).t).toBe('保存到空间')
  })
  test('负输入复现：按钮挂在两张卡的外层容器上（走太高圈到大容器）→ ambiguous，不点击', () => {
    // 真实歧义形态：B 的标题锚点向上走经过 B 卡（无按钮）后进入同时含 A/B 标题的大容器。
    const cardA = makeCard('加法计算器', null)
    const cardB = makeCard('BMI 计算器', null)
    const bigContainer = fakeEl('div', {}, [cardA, cardB, fakeEl('button', { text: '保存到空间' })])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(bigContainer, selector).map(asProbeEl) }
    const found = findCardButtonByTitleAnchor(doc, cfg(['加法计算器']))
    expect(found).toEqual({ ambiguous: true })
    // 不带排除标题时同一路径能点到（此时容器只含 B 标题——用于对照）。
    const docNoExclude = { querySelectorAll: (selector: string) => qsAllFake(bigContainer, selector).map(asProbeEl) }
    const foundNoExclude = findCardButtonByTitleAnchor(docNoExclude, cfg([]))
    expect(foundNoExclude).not.toBeNull()
  })
  test('按钮在视口下沿之外 → scrolled（由调用方滚动重试）', () => {
    const card = fakeEl('div', {}, [fakeEl('span', { text: 'BMI 计算器' }), fakeEl('button', { text: '保存到空间', rect: { width: 80, height: 30, top: 900, bottom: 930, x: 10, y: 900 } })])
    const doc = { querySelectorAll: (selector: string) => qsAllFake(fakeEl('div', {}, [card]), selector).map(asProbeEl) }
    expect(findCardButtonByTitleAnchor(doc, cfg([]))).toBe('scrolled')
  })
})

// ------------------------------------------------------------------ 环境受阻信号（实测事实二）

describe('classifyChatEnvErrorText（聊天区类型化报错 → env_blocked）', () => {
  test('每个已知信号都命中，并带脱敏片段', () => {
    for (const snippet of CHAT_ENV_ERROR_SNIPPETS) {
      const hits = classifyChatEnvErrorText(`前置文字 ${snippet} 后续`)
      expect(hits.length).toBe(1)
      expect(hits[0]!.signal).toBe('chat_typed_error')
    }
  })
  test('「显示技术详情」按钮在聊天区 → chat_tech_details_button', () => {
    const hits = classifyChatEnvErrorText('回合失败 显示技术详情')
    expect(hits.map((hit) => hit.signal)).toContain('chat_tech_details_button')
  })
  test('干净文字零命中（正例对照）', () => {
    expect(classifyChatEnvErrorText('两数之和是 12。已生成应用。')).toEqual([])
    expect(classifyChatEnvErrorText('')).toEqual([])
  })
})

describe('diag.log 的 admin_request_failed 分类（实测：myapps:publish 500 是确定性故障）', () => {
  const publishLine = '{"ts":"2026-12-12T19:41:24.060Z","event":"admin_request_failed","method":"POST","pathTemplate":"/api/client/product-spaces/:id/my-apps/:id/publish","status":500,"errorCode":"myapps_service_unavailable","requestId":"req_x","traceId":"req_x","durationMs":407}'
  const authLine = '{"ts":"2026-12-12T19:41:10.699Z","event":"admin_request_failed","method":"GET","pathTemplate":"/api/projects/:id/prompts","status":401,"errorCode":"pprompt_signin_required","requestId":"req_y","traceId":"req_y","durationMs":803}'
  test('解析：event 不是 admin_request_failed / 坏 JSON → null', () => {
    expect(parseDiagFailureLine(publishLine)?.status).toBe(500)
    expect(parseDiagFailureLine(publishLine)?.path).toContain('/publish')
    expect(parseDiagFailureLine('{"event":"other"}')).toBeNull()
    expect(parseDiagFailureLine('not json')).toBeNull()
  })
  test('环境类判定：status ≥ 500 或会话/鉴权类 errorCode；可选按路径收窄', () => {
    const publish = parseDiagFailureLine(publishLine)!
    expect(isEnvClassDiagFailure(publish)).toBe(true)
    expect(isEnvClassDiagFailure(publish, /my-apps/)).toBe(true)
    expect(isEnvClassDiagFailure(publish, /\/model\//)).toBe(false)
    const auth = parseDiagFailureLine(authLine)!
    expect(isEnvClassDiagFailure(auth)).toBe(true)
    const plain404 = parseDiagFailureLine('{"ts":"2026-12-12T19:00:00Z","event":"admin_request_failed","method":"GET","pathTemplate":"/api/x","status":404,"errorCode":"not_found"}')!
    expect(isEnvClassDiagFailure(plain404)).toBe(false)
  })
  test('扫描：时间窗过滤（窗口外的 5xx 不算步骤内新增）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-diag-'))
    try {
      const diagPath = join(dir, 'diag.log')
      writeFileSync(diagPath, [
        '{"ts":"2026-12-12T10:00:00.000Z","event":"admin_request_failed","method":"POST","pathTemplate":"/api/x/my-apps/y/publish","status":500,"errorCode":"myapps_service_unavailable"}',
        publishLine,
        authLine,
      ].join('\n'), { mode: 0o600 })
      const inWindow = scanDiagFailures(diagPath, '2026-12-12T19:41:00.000Z', '2026-12-12T19:42:00.000Z', /my-apps/)
      expect(inWindow.hits).toHaveLength(1)
      expect(inWindow.hits[0]!.status).toBe(500)
      const all = scanDiagFailures(diagPath, '2026-12-12T00:00:00.000Z')
      expect(all.hits.length).toBeGreaterThanOrEqual(2)
      expect(scanDiagFailures(join(dir, 'missing.log'), '2026-12-12T00:00:00.000Z').read_ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('会话 jsonl 的 API 错误信号（type=assistant + model=<synthetic> / isApiErrorMessage）', () => {
  test('解析：合成助手与 isApiErrorMessage 命中；普通助手行不命中', () => {
    expect(parseSessionJsonlApiErrorLine('{"type":"assistant","message":{"model":"<synthetic>"},"ts":"2026-12-12T19:41:00Z"}')).toBe('synthetic_assistant')
    expect(parseSessionJsonlApiErrorLine('{"type":"assistant","isApiErrorMessage":true}')).toBe('api_error_message')
    expect(parseSessionJsonlApiErrorLine('{"type":"assistant","message":{"model":"claude-x"}}')).toBeNull()
    expect(parseSessionJsonlApiErrorLine('{"type":"user","message":{"role":"user"}}')).toBeNull()
    expect(parseSessionJsonlApiErrorLine('not json')).toBeNull()
    expect(parseSessionJsonlApiErrorLine('')).toBeNull()
  })
  test('扫描真实文件（正例 + 无信号文件对照）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-jsonl-'))
    try {
      const bad = join(dir, 'session.jsonl')
      writeFileSync(bad, [
        '{"type":"user","message":{"role":"user","content":"hi"}}',
        '{"type":"assistant","message":{"model":"<synthetic>"},"isApiErrorMessage":true,"ts":"2026-12-12T19:41:01Z"}',
      ].join('\n'), { mode: 0o600 })
      const scan = scanSessionJsonlForApiErrors([bad])
      expect(scan.read_ok).toBe(true)
      expect(scan.hits.map((hit) => hit.kind)).toContain('synthetic_assistant')
      const good = join(dir, 'clean.jsonl')
      writeFileSync(good, '{"type":"assistant","message":{"model":"claude-x"}}\n', { mode: 0o600 })
      expect(scanSessionJsonlForApiErrors([good]).hits).toEqual([])
      expect(scanSessionJsonlForApiErrors([join(dir, 'missing.jsonl')]).read_ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('collectEnvFailureEvidence（三类信号汇成 env_blocked + 脱敏证据）', () => {
  test('正例：diag 5xx + 合成助手 → env_blocked=true，signals/evidence 齐', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-env-'))
    try {
      // 实例目录布局：<dir>/config/logs/diag.log + config/workspaces/.../sessions/<sid>/session.jsonl
      const sessionDir = join(dir, 'config', 'workspaces', 'ws', 'project-sessions', 'prj', 'sessions', 's-1')
      mkdirSync(join(sessionDir, 'data'), { recursive: true })
      mkdirSync(join(dir, 'config', 'logs'), { recursive: true })
      writeFileSync(join(sessionDir, 'session.jsonl'), '{"type":"assistant","message":{"model":"<synthetic>"}}\n', { mode: 0o600 })
      writeFileSync(join(dir, 'config', 'logs', 'diag.log'), '{"ts":"2026-12-12T19:41:24.060Z","event":"admin_request_failed","method":"POST","pathTemplate":"/api/x/my-apps/y/publish","status":500,"errorCode":"myapps_service_unavailable"}\n', { mode: 0o600 })
      const evidence = await collectEnvFailureEvidence({
        instanceDir: dir,
        sessionId: 's-1',
        sinceIso: '2026-12-12T19:41:00.000Z',
        chat: { read_ok: true, matched: 1, visible: 1, clean: 1, text: 'No connection slug available' },
      })
      expect(evidence.env_blocked).toBe(true)
      expect(evidence.signals).toContain('chat_typed_error')
      expect(evidence.signals).toContain('session_jsonl_synthetic_assistant')
      expect(evidence.signals).toContain('diag_admin_request_failed')
      expect(evidence.evidence.join('\n')).toContain('myapps_service_unavailable')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('负例：干净聊天 + 无日志 → env_blocked=false（不得凭空记环境受阻）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-env-'))
    try {
      const evidence = await collectEnvFailureEvidence({
        instanceDir: dir,
        sessionId: null,
        sinceIso: '2026-12-12T19:41:00.000Z',
        chat: { read_ok: true, matched: 1, visible: 1, clean: 1, text: '已生成应用，两数之和是 12。' },
      })
      expect(evidence.env_blocked).toBe(false)
      expect(evidence.signals).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ------------------------------------------------------------------ S 侧的落盘与复用校验（M9/L4）

describe('writeResultJson / resolveEvidenceDir（M9：建目录、证据目录在仓库外）', () => {
  test('writeResultJson 自动建缺失的目录（旧行为 ENOENT → INTERNAL_ERROR）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apps-refactor-space-m9-'))
    try {
      const file = join(dir, 'a', 'b', 'result.json')
      writeResultJson(file, { ok: true })
      expect(existsSync(file)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('resolveEvidenceDir：仓库内的路径被拒；仓库外拼 space/<子命令>', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'apps-refactor-space-repo-'))
    const outside = mkdtempSync(join(tmpdir(), 'apps-refactor-space-out-'))
    try {
      expect(() => resolveEvidenceDir(join(repoRoot, 'evidence'), repoRoot, 'home')).toThrow()
      expect(resolveEvidenceDir(join(outside, 'evidence'), repoRoot, 'home')).toBe(join(outside, 'evidence', 'space', 'home'))
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('validateReuseState（L4：--reuse 要核实构建一致且应用还在）', () => {
  const writeSession = (root: string, instance: number, head: string, sessionId: string, appIds: string[]): string => {
    const instanceDir = join(root, `instance-${instance}`)
    const runDir = join(instanceDir, 'run')
    mkdirSync(runDir, { recursive: true })
    const session = {
      schema_version: 1,
      instance,
      repo_root: root,
      head,
      main_bundle_sha256: 'x',
      admin_url: 'https://staging.example',
      admin_url_source: 'argument',
      account_profile: 'p',
      pid: 1,
      debug_port: 1,
      cdp_ws_url: 'ws://127.0.0.1:1',
      profile_dir: 'p',
      marker: join(runDir, 'launch-wrapper.cjs'),
      user_data_dir: 'u',
      fake_admin_pid: null,
      handler_before: {},
      other_instances_at_launch: [],
      started_at: '2026-12-12T00:00:00.000Z',
    }
    writeFileSync(join(instanceDir, 'session.json'), JSON.stringify(session), { mode: 0o600 })
    if (sessionId) {
      const sessionDir = join(instanceDir, 'config', 'workspaces', 'ws', 'project-sessions', 'prj', 'sessions', sessionId)
      mkdirSync(join(sessionDir, 'data', 'genui-apps'), { recursive: true })
      writeFileSync(join(sessionDir, 'session.jsonl'), '{"type":"user"}\n', { mode: 0o600 })
      for (const appId of appIds) {
        const appDir = join(sessionDir, 'data', 'genui-apps', appId)
        mkdirSync(appDir, { recursive: true })
        writeFileSync(join(appDir, 'index.html'), '<html></html>', { mode: 0o600 })
      }
    }
    return instanceDir
  }
  const makeState = (head: string, sessionId: string) => ({
    schema_version: 1 as const,
    instance: 1,
    instance_root: '',
    project_id: 'prj',
    session_id: sessionId,
    space_kind: 'enterprise' as const,
    app_a: { app_id: 'app-a', title: null, saved_local: true, buttons_after: [] },
    app_b: { app_id: 'app-b', title: null, saved_space: true, buttons_after: [] },
    saved_at: '2026-12-12T10:00:00.000Z',
    repo_head: head,
  })

  test('正例：repo_head 一致且 A/B 文件都在 → 无问题', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apps-refactor-space-l4-'))
    try {
      writeSession(root, 1, 'head-1', 's-ok', ['app-a', 'app-b'])
      const problems = await validateReuseState(makeState('head-1', 's-ok'), root, 1, root)
      expect(problems).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test('负输入复现：repo_head 换了构建 → 不复用；应用文件被删 → 不复用', async () => {
    const root = mkdtempSync(join(tmpdir(), 'apps-refactor-space-l4-'))
    try {
      const instanceDir = writeSession(root, 1, 'head-2', 's-1', [])
      const problems = await validateReuseState(makeState('head-1', 's-1'), root, 1, root)
      expect(problems.some((p) => p.includes('repo_head'))).toBe(true)
      expect(problems.some((p) => p.includes('app-a'))).toBe(true)
      expect(problems.some((p) => p.includes('app-b'))).toBe(true)
      expect(instanceDir).toContain('instance-1')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
