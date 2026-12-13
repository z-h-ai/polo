// skill-import.ts 纯函数单测（不起客户端）。覆盖 Plan「证明」命令块二第 3 条列的五点：
// 提示原文三档格式；51.0/50.0 MB 原文；conclude 汇总规则（含 RAC-D1-05 两份都过才过）；
// 用例文件七条元数据；launch.ts 源码含对话框拦截键。另补夹具与解析的回归项，以及
// 审查修复的回归项：conclude 场景×账号完整性（P2，子进程真跑）、同账号重跑替换、
// 限额来源须 staging、RAC-D1-01 计数判据、夹具只删五个、run 循环前早退。
// 运行：bun test apps/electron/e2e/live-admin/journeys/skill-import.test.ts
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  FIXTURE_NAMES,
  OVERSIZE_EXTRA_BYTES,
  buildFixtureSet,
  buildOversizeToast,
  collectScenarioResults,
  compareLimits,
  countDeltaOk,
  expectedAccountsByScenario,
  formatSize,
  oversizeBytesFor,
  parseOversizeToast,
  removeFixtureFiles,
  resolveStagingOrigin,
  summarizeConclusions,
  validateClientCases,
  writeResult,
  type ClientCase,
  type FixturesFile,
  type ScenarioResult,
  type StepResult,
} from './skill-import.ts'

const LAUNCH_SOURCE = readFileSync(join(import.meta.dir, '..', 'launch.ts'), 'utf8')
const CASES_RAW = JSON.parse(readFileSync(join(import.meta.dir, 'cases', 'skill-import.json'), 'utf8')) as unknown

function step(passed: boolean, overrides: Partial<StepResult> = {}): StepResult {
  return {
    name: 'import-acc-basic',
    account: 'enterprise',
    dialog_calls: 1,
    toast_type: passed ? 'success' : 'error',
    toast_text: passed ? '导入成功' : '导入失败',
    screenshot: '01-toast.png',
    passed,
    ...overrides,
  }
}

function scenario(id: string, steps: StepResult[]): ScenarioResult {
  return { scenario_id: id, account: steps[0]?.account ?? 'enterprise', passed: steps.every((s) => s.passed), steps }
}

describe('formatSize（客户端同一规则的三档格式）', () => {
  test('小于 1024 记 B', () => {
    expect(formatSize(0)).toBe('0 B')
    expect(formatSize(512)).toBe('512 B')
    expect(formatSize(1023)).toBe('1023 B')
  })

  test('小于 1 MiB 记 KB（一位小数）', () => {
    expect(formatSize(1024)).toBe('1.0 KB')
    expect(formatSize(2048)).toBe('2.0 KB')
    expect(formatSize(1048575)).toBe('1024.0 KB')
  })

  test('其余记 MB（一位小数）', () => {
    expect(formatSize(1048576)).toBe('1.0 MB')
    expect(formatSize(52428800)).toBe('50.0 MB')
    expect(formatSize(53477376)).toBe('51.0 MB')
  })
})

describe('超限提示原文（按限额与超限文件字节数拼装）', () => {
  test('限额 52428800 与超限文件 53477376 拼出含 51.0 MB 与 50.0 MB 的原文', () => {
    const toast = buildOversizeToast(53477376, 52428800)
    expect(toast).toContain('51.0 MB')
    expect(toast).toContain('50.0 MB')
    expect(toast).toBe('压缩包 51.0 MB，超过 50.0 MB 的压缩包上限。请精简包内大文件后重新打包，或联系管理员调高上限。')
  })

  test('超限夹具字节数 = 限额 + 1 MiB', () => {
    expect(OVERSIZE_EXTRA_BYTES).toBe(1048576)
    expect(oversizeBytesFor(52428800)).toBe(53477376)
  })

  test('parseOversizeToast 能从原文取回两段数字；非超限提示返回 null', () => {
    const parsed = parseOversizeToast(buildOversizeToast(53477376, 52428800))
    expect(parsed).toEqual({ actual: '51.0 MB', limit: '50.0 MB' })
    expect(parseOversizeToast('导入成功')).toBeNull()
    expect(parseOversizeToast(null)).toBeNull()
  })
})

describe('summarizeConclusions（conclude 汇总规则）', () => {
  const ALL_IDS = ['RAC-D1-01', 'RAC-D1-02', 'RAC-D1-03', 'RAC-D1-05', 'RAC-D1-06', 'RAC-D1-07']

  test('通过的场景不写 category/origin/blocking/note，证据路径指向 result.json', () => {
    const results: Record<string, ScenarioResult> = {}
    for (const id of ALL_IDS) results[id] = scenario(id, [step(true)])
    const conclusions = summarizeConclusions(results, {})
    expect(Object.keys(conclusions).sort()).toEqual([...ALL_IDS].sort())
    for (const id of ALL_IDS) {
      const entry = conclusions[id] as Record<string, unknown>
      expect(entry.status).toBe('passed')
      expect(entry.source).toBe('live-product-experience-loop')
      expect('category' in entry).toBe(false)
      expect('origin' in entry).toBe(false)
      expect('blocking' in entry).toBe(false)
      expect('note' in entry).toBe(false)
      expect(entry.evidence).toBe(`external/${id}/result.json`)
    }
  })

  test('未过的场景写齐四个键：failed、product、pre_existing、blocking', () => {
    const results: Record<string, ScenarioResult> = {
      'RAC-D1-06': scenario('RAC-D1-06', [step(false, { name: 'import-acc-legacy', code: 'TOAST_TEXT_MISMATCH' })]),
    }
    const conclusions = summarizeConclusions(results, {})
    const entry = conclusions['RAC-D1-06'] as Record<string, unknown>
    expect(entry.status).toBe('failed')
    expect(entry.category).toBe('product')
    expect(entry.origin).toBe('pre_existing')
    expect(entry.blocking).toBe(true)
    expect(typeof entry.note).toBe('string')
    expect((entry.note as string)).toContain('TOAST_TEXT_MISMATCH')
    expect(entry.evidence).toBe('external/RAC-D1-06/result.json')
  })

  test('RAC-D1-05 两份结果都过才过；任一未过整场景未过', () => {
    const bothPass = summarizeConclusions({
      'RAC-D1-05': scenario('RAC-D1-05', [step(true), step(true, { account: 'personal', name: 'import-acc-space-personal' })]),
    }, {})
    expect((bothPass['RAC-D1-05'] as Record<string, unknown>).status).toBe('passed')

    const oneFails = summarizeConclusions({
      'RAC-D1-05': scenario('RAC-D1-05', [step(true), step(false, { account: 'personal', name: 'import-acc-space-personal', code: 'SCREEN_UNEXPECTED' })]),
    }, {})
    const entry = oneFails['RAC-D1-05'] as Record<string, unknown>
    expect(entry.status).toBe('failed')
    expect(entry.category).toBe('product')
    expect(entry.blocking).toBe(true)
    expect((entry.note as string)).toContain('SCREEN_UNEXPECTED')
  })
})

describe('用例文件 cases/skill-import.json（七条，元数据照索引脚本取值）', () => {
  test('校验零问题：七条、场景编号齐全', () => {
    expect(validateClientCases(CASES_RAW)).toEqual([])
    const cases = (CASES_RAW as { cases: { meta: Record<string, unknown> }[] }).cases
    expect(cases.length).toBe(7)
    const scenarioIds = new Set(cases.flatMap((c) => c.meta.scenario_ids as string[]))
    for (const id of ['RAC-D1-01', 'RAC-D1-02', 'RAC-D1-03', 'RAC-D1-05', 'RAC-D1-06', 'RAC-D1-07']) {
      expect(scenarioIds.has(id)).toBe(true)
    }
    // RAC-D1-04 只有接口检查，不在客户端用例里。
    expect(scenarioIds.has('RAC-D1-04')).toBe(false)
  })

  test('RAC-D1-05 由企业与个人两条用例各覆盖一次', () => {
    const cases = (CASES_RAW as { cases: { meta: { case_id: string; scenario_ids: string[] }; account: string }[] }).cases
    const d105 = cases.filter((c) => (c.meta.scenario_ids as string[]).includes('RAC-D1-05'))
    expect(d105.map((c) => c.account).sort()).toEqual(['enterprise', 'personal'])
  })

  test('损坏的用例文件报出具体问题', () => {
    expect(validateClientCases({ schema_version: 2, cases: [] })).toContain('schema_version 必须是 1')
    expect(validateClientCases(null)).toContain('cases 必须是数组')
    const broken = { schema_version: 1, cases: [{ meta: { case_id: 'X', source_card: 'WRONG' } }] }
    const issues = validateClientCases(broken)
    expect(issues.length).toBeGreaterThan(1)
    expect(issues.join('；')).toContain('缺场景 RAC-D1-01')
  })
})

describe('launch.ts 源码含对话框应答拦截（Plan 4.1）', () => {
  test('包装入口源码里有 dialog_answer_file 与 electron.dialog.showOpenDialog', () => {
    expect(LAUNCH_SOURCE).toContain('dialog_answer_file')
    expect(LAUNCH_SOURCE).toContain('dialog_calls_file')
    expect(LAUNCH_SOURCE).toContain('electron.dialog.showOpenDialog')
    expect(LAUNCH_SOURCE).toContain('dialog_hooked')
  })

  test('wrapper-config 写出 open-dialog-answer.json 与 open-dialog-calls.jsonl 两个键', () => {
    expect(LAUNCH_SOURCE).toContain(`join(runDir, 'open-dialog-answer.json')`)
    expect(LAUNCH_SOURCE).toContain(`join(runDir, 'open-dialog-calls.jsonl')`)
  })
})

describe('launch.ts 原生确认框的脚本应答（POO-339 APPTAB-07：AI 处理中关应用页签的确认走主进程原生弹窗）', () => {
  test('包装入口挂了 electron.dialog.showMessageBox，答案文件与调用记录各一个', () => {
    expect(LAUNCH_SOURCE).toContain('message_box_answer_file')
    expect(LAUNCH_SOURCE).toContain('message_box_calls_file')
    expect(LAUNCH_SOURCE).toContain('electron.dialog.showMessageBox = answeredShowMessageBox')
    // 自检标志进 diag：launch 证据能看到钩子是否真的挂上。
    expect(LAUNCH_SOURCE).toContain('dialog_hooked, message_box_hooked }')
  })

  test('答案必须是整数按钮下标才算脚本应答，否则走真实对话框；应答原样返回 response 与 checkboxChecked', () => {
    expect(LAUNCH_SOURCE).toContain('Number.isInteger(answer.response)')
    expect(LAUNCH_SOURCE).toContain('return { response: answer.response, checkboxChecked: Boolean(answer.checkboxChecked) }')
    expect(LAUNCH_SOURCE).toContain('return realShowMessageBox.apply(this, args)')
    // 一问一答：脚本答案用掉即删，之后的对话框（如停止实例时的退出确认）不会被旧答案自动应答。
    const i = LAUNCH_SOURCE.indexOf('if (scripted) {')
    const j = LAUNCH_SOURCE.indexOf("fs.unlinkSync(config.message_box_answer_file)")
    const k = LAUNCH_SOURCE.indexOf('return { response: answer.response, checkboxChecked: Boolean(answer.checkboxChecked) }')
    expect(i).toBeGreaterThan(0)
    expect(j).toBeGreaterThan(i)
    expect(k).toBeGreaterThan(j)
  })

  test('wrapper-config 写出 message-box-answer.json 与 message-box-calls.jsonl 两个键', () => {
    expect(LAUNCH_SOURCE).toContain(`join(runDir, 'message-box-answer.json')`)
    expect(LAUNCH_SOURCE).toContain(`join(runDir, 'message-box-calls.jsonl')`)
  })
})

describe('writeResult（同账号重跑替换既有条目，另一账号追加；审查应改 3）', () => {
  const dirs: string[] = []
  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pol326-writeresult-'))
    dirs.push(dir)
    return dir
  }

  test('首次写入：单账号一步', () => {
    const dir = tempDir()
    const result = writeResult(dir, 'RAC-D1-01', 'enterprise', step(true, { name: 'import-acc-basic' }))
    expect(result.steps).toHaveLength(1)
    expect(result.passed).toBe(true)
  })

  test('同账号重跑：替换该账号既有条目，不叠加', () => {
    const dir = tempDir()
    writeResult(dir, 'RAC-D1-01', 'enterprise', step(true, { name: 'import-acc-basic', toast_text: '第一次' }))
    const rerun = writeResult(dir, 'RAC-D1-01', 'enterprise', step(true, { name: 'import-acc-basic', toast_text: '重跑一次' }))
    expect(rerun.steps).toHaveLength(1)
    expect(rerun.steps[0]?.toast_text).toBe('重跑一次')
  })

  test('另一账号：追加，且重跑不抹掉对方条目', () => {
    const dir = tempDir()
    writeResult(dir, 'RAC-D1-05', 'enterprise', step(true, { name: 'import-acc-space-enterprise' }))
    writeResult(dir, 'RAC-D1-05', 'personal', step(true, { name: 'import-acc-space-personal', account: 'personal' }))
    const rerun = writeResult(dir, 'RAC-D1-05', 'enterprise', step(false, { name: 'import-acc-space-enterprise', code: 'SCREEN_UNEXPECTED' }))
    expect(rerun.steps).toHaveLength(2)
    expect(rerun.steps.map((s) => s.account).sort()).toEqual(['enterprise', 'personal'])
    // 整场景判定：任一账号未过即未过。
    expect(rerun.passed).toBe(false)
  })

  test('临时目录用完删除', () => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
})

describe('conclude 的场景×账号完整性（审查 P2，子进程真跑 conclude）', () => {
  const dirs: string[] = []
  const ALL_SCENARIOS = ['RAC-D1-01', 'RAC-D1-02', 'RAC-D1-03', 'RAC-D1-05', 'RAC-D1-06', 'RAC-D1-07']

  function makeEvidence(d105Accounts: string[]): string {
    const root = mkdtempSync(join(tmpdir(), 'pol326-conclude-'))
    dirs.push(root)
    const external = join(root, 'external')
    mkdirSync(external, { recursive: true })
    for (const scenarioId of ALL_SCENARIOS) {
      const accounts = scenarioId === 'RAC-D1-05' ? d105Accounts : ['enterprise']
      mkdirSync(join(external, scenarioId), { recursive: true })
      const result: ScenarioResult = {
        scenario_id: scenarioId,
        account: accounts[accounts.length - 1] ?? 'enterprise',
        passed: true,
        steps: accounts.map((account) => step(true, { name: `import-${scenarioId}`, account })),
      }
      writeFileSync(join(external, scenarioId, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
    }
    return external
  }

  function runConclude(evidenceDir: string): { status: number; stdout: string } {
    const proc = spawnSync(process.execPath, [join(import.meta.dir, 'skill-import.ts'), 'conclude', '--evidence-dir', evidenceDir], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    return { status: proc.status ?? -1, stdout: proc.stdout ?? '' }
  }

  test('两份都齐：退出 0 并写出 external-conclusions.json', () => {
    const external = makeEvidence(['enterprise', 'personal'])
    const run = runConclude(external)
    expect(run.status, run.stdout).toBe(0)
    expect(existsSync(join(resolve(external, '..'), 'external-conclusions.json'))).toBe(true)
  })

  test('RAC-D1-05 只有企业一份：退出 1 CONCLUSIONS_INCOMPLETE，missing 含 RAC-D1-05/personal，不写出结论文件（先红：旧实现假通过）', () => {
    const external = makeEvidence(['enterprise'])
    const run = runConclude(external)
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { ok: boolean; code?: string; missing?: string[] }
    expect(line.ok).toBe(false)
    expect(line.code).toBe('CONCLUSIONS_INCOMPLETE')
    expect(line.missing).toContain('RAC-D1-05/personal')
    expect(existsSync(join(resolve(external, '..'), 'external-conclusions.json'))).toBe(false)
  })

  test('整个场景的 result.json 缺失：missing 按应有账号逐对报', () => {
    const external = makeEvidence(['enterprise', 'personal'])
    rmSync(join(external, 'RAC-D1-06'), { recursive: true, force: true })
    const run = runConclude(external)
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { missing?: string[] }
    expect(line.missing).toContain('RAC-D1-06/enterprise')
  })

  test('临时目录用完删除', () => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
})

describe('expectedAccountsByScenario 与 collectScenarioResults（审查 P2 纯函数）', () => {
  const CASES = (CASES_RAW as { cases: ClientCase[] }).cases

  test('从用例文件推出应有账号集合：RAC-D1-05 两份，其余单份', () => {
    const expected = expectedAccountsByScenario(CASES)
    expect(Object.keys(expected).sort()).toEqual(['RAC-D1-01', 'RAC-D1-02', 'RAC-D1-03', 'RAC-D1-05', 'RAC-D1-06', 'RAC-D1-07'])
    expect(expected['RAC-D1-05']).toEqual(['enterprise', 'personal'])
    expect(expected['RAC-D1-01']).toEqual(['enterprise'])
    expect(expected['RAC-D1-07']).toEqual(['enterprise'])
  })

  test('collectScenarioResults：齐/缺一个账号/整个文件缺失', () => {
    const complete = collectScenarioResults(CASES, (id) =>
      id === 'RAC-D1-05'
        ? { scenario_id: id, account: 'personal', passed: true, steps: [step(true, { account: 'enterprise' }), step(true, { account: 'personal', name: 'import-acc-space-personal' })] }
        : { scenario_id: id, account: 'enterprise', passed: true, steps: [step(true)] },
    )
    expect(complete.missing).toEqual([])
    expect(Object.keys(complete.results).sort()).toHaveLength(6)

    const onlyEnterprise = collectScenarioResults(CASES, (id) => ({
      scenario_id: id,
      account: 'enterprise',
      passed: true,
      steps: [step(true)],
    }))
    expect(onlyEnterprise.missing).toEqual(['RAC-D1-05/personal'])

    const fileMissing = collectScenarioResults(CASES, () => null)
    // 顺序跟用例文件一致，这里排序后比较集合。
    expect([...fileMissing.missing].sort()).toEqual([
      'RAC-D1-01/enterprise',
      'RAC-D1-02/enterprise',
      'RAC-D1-03/enterprise',
      'RAC-D1-05/enterprise',
      'RAC-D1-05/personal',
      'RAC-D1-06/enterprise',
      'RAC-D1-07/enterprise',
    ].sort())
  })

  test('collectScenarioResults：scenario_id 对不上也按缺处理', () => {
    const mismatched = collectScenarioResults(CASES, (id) => ({
      scenario_id: id === 'RAC-D1-06' ? 'RAC-D1-99' : id,
      account: 'enterprise',
      passed: true,
      steps: [step(true)],
    }))
    expect(mismatched.missing).toContain('RAC-D1-06/enterprise')
  })
})

describe('compareLimits（RAC-D1-07 限额来源须 staging；审查应改 4）', () => {
  const stagingFixtures: FixturesFile = {
    schema_version: 1,
    source: 'staging',
    limits: { maxArchiveBytes: 52428800 },
    oversize_bytes: 53477376,
    expected_oversize_toast: buildOversizeToast(53477376, 52428800),
    fixtures_dir: '/tmp/fixtures',
    fixtures: {},
  }

  test('source=staging 且提示两段与格式化结果一致 → equal true、无码；记录写明 source', () => {
    const record = compareLimits(stagingFixtures, stagingFixtures.expected_oversize_toast)
    expect(record.source).toBe('staging')
    expect(record.equal).toBe(true)
    expect(record.code).toBeNull()
    expect(record.limit_from_toast).toBe('50.0 MB')
    expect(record.actual_from_toast).toBe('51.0 MB')
  })

  test('source=offline → equal false、code LIMITS_SOURCE_NOT_STAGING（数字碰巧一致也不放行）', () => {
    const offline: FixturesFile = { ...stagingFixtures, source: 'offline' }
    const record = compareLimits(offline, stagingFixtures.expected_oversize_toast)
    expect(record.equal).toBe(false)
    expect(record.code).toBe('LIMITS_SOURCE_NOT_STAGING')
    expect(record.source).toBe('offline')
  })

  test('source=staging 但提示缺两段数字 → code LIMITS_MISMATCH', () => {
    const record = compareLimits(stagingFixtures, '导入失败')
    expect(record.equal).toBe(false)
    expect(record.code).toBe('LIMITS_MISMATCH')
  })

  test('source=staging 但上限段不一致 → code LIMITS_MISMATCH', () => {
    const record = compareLimits(stagingFixtures, buildOversizeToast(53477376, 41943040))
    expect(record.limit_from_toast).toBe('40.0 MB')
    expect(record.equal).toBe(false)
    expect(record.code).toBe('LIMITS_MISMATCH')
  })
})

describe('countDeltaOk（RAC-D1-01 计数由 0 变 1；审查建议采纳）', () => {
  test('RAC-D1-01：0→1 过，其余计数不过；别的场景不卡计数', () => {
    expect(countDeltaOk('RAC-D1-01', 0, 1)).toBe(true)
    expect(countDeltaOk('RAC-D1-01', 0, 0)).toBe(false)
    expect(countDeltaOk('RAC-D1-01', 0, 2)).toBe(false)
    expect(countDeltaOk('RAC-D1-01', 1, 2)).toBe(false)
    expect(countDeltaOk('RAC-D1-01', -1, 1)).toBe(false)
    expect(countDeltaOk('RAC-D1-06', 3, 4)).toBe(true)
  })
})

describe('removeFixtureFiles（只删五个夹具再 rmdir，不递归强删；审查建议采纳）', () => {
  function makeFixturesDir(withExtra: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), 'pol326-fixrm-'))
    for (const name of FIXTURE_NAMES) writeFileSync(join(dir, name), 'x')
    if (withExtra) writeFileSync(join(dir, 'extra.txt'), 'keep-me')
    return dir
  }

  test('目录里只有五个夹具：五文件删净、目录消失', () => {
    const dir = makeFixturesDir(false)
    const outcome = removeFixtureFiles(dir)
    expect(outcome).toEqual({ filesGone: true, dirGone: true })
  })

  test('目录里有别的文件：五文件删净、目录保留现场', () => {
    const dir = makeFixturesDir(true)
    const outcome = removeFixtureFiles(dir)
    expect(outcome.filesGone).toBe(true)
    expect(outcome.dirGone).toBe(false)
    expect(existsSync(join(dir, 'extra.txt'))).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('prepare 在线一侧的硬性写法（审查建议采纳，源码断言）', () => {
  const SOURCE = readFileSync(join(import.meta.dir, 'skill-import.ts'), 'utf8')

  test('fetchStagingLimit 的两个 fetch 都 redirect: manual（不跟随重定向）', () => {
    // 只数 fetchStagingLimit 函数体（注释里的写法说明不算）。
    const body = SOURCE.slice(SOURCE.indexOf('async function fetchStagingLimit'), SOURCE.indexOf('async function cmdPrepare'))
    expect(body.match(/redirect: 'manual'/g)).toHaveLength(2)
    expect(body).toContain('AbortSignal.timeout(30000)')
  })

  test('登录令牌 registerSecret（进脱敏名单）', () => {
    expect(SOURCE).toContain('registerSecret(loginBody.accessToken)')
  })

  test('导入结束（无论成否）即删 open-dialog-answer.json', () => {
    expect(SOURCE).toContain("rmSync(answerFile, { force: true })")
  })
})

describe('prepare 的 --admin-url 判定（照服务端 resolveStagingOrigin 同款，审查 D1 采纳）', () => {
  const HOST = 'staging.admin.z-h-ai.com'

  const rejects: Array<[string, string]> = [
    [`http://${HOST}`, 'http 被拒'],
    [`https://${HOST}:8443`, '带端口被拒'],
    [`https://${HOST}/console`, '带路径被拒'],
    [`https://${HOST}/?x=1`, '带查询串被拒'],
    [`https://${HOST}/#top`, '带锚点被拒'],
    [`https://user:pass@${HOST}`, 'userinfo（user:pass）被拒'],
    [`https://user@${HOST}`, 'userinfo（仅用户名）被拒'],
    [`https://${HOST}.`, '末尾一点被拒'],
    [`https://${HOST}..`, '末尾多点被拒'],
    ['https://evil.example.com', '异主机被拒'],
    ['not-a-url', '不是合法 URL 被拒'],
  ]
  for (const [raw, label] of rejects) {
    test(label, () => {
      expect(() => resolveStagingOrigin(raw)).toThrow()
    })
  }

  const accepts: Array<[string, string]> = [
    [`https://${HOST}`, `https://${HOST}`],
    [`https://${HOST}/`, `https://${HOST}`],
  ]
  for (const [raw, origin] of accepts) {
    test(`合法形态 ${raw} 返回归一 origin`, () => {
      expect(resolveStagingOrigin(raw)).toBe(origin)
    })
  }

  test('非法地址走子进程 prepare：以用法错误退出 2（USAGE_ERROR，不发请求）', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol326-prepurl-'))
    const proc = spawnSync(
      process.execPath,
      [join(import.meta.dir, 'skill-import.ts'), 'prepare', '--admin-url', `http://${HOST}`, '--evidence-dir', join(base, 'ev')],
      { encoding: 'utf8', timeout: 90_000 },
    )
    expect(proc.status).toBe(2)
    const line = JSON.parse((proc.stdout ?? '').trim().split('\n').pop() ?? '{}') as { ok: boolean; code?: string }
    expect(line.code).toBe('USAGE_ERROR')
    rmSync(base, { recursive: true, force: true })
  })
})

describe('run 的循环前早退（审查 P6，子进程；假会话，不连 CDP 不起客户端）', () => {
  const dirs: string[] = []

  function makeInstance(base: string, instance: number, adminUrl = 'https://staging.admin.z-h-ai.com'): string {
    const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..', '..')
    const tag = createHash('sha256').update(realpathSync(repoRoot)).digest('hex').slice(0, 8)
    const instanceDir = join(base, 'live-admin', tag, `instance-${instance}`)
    const runDir = join(instanceDir, 'run')
    mkdirSync(runDir, { recursive: true })
    const marker = join(runDir, 'launch-wrapper.cjs')
    writeFileSync(marker, '')
    const session = {
      schema_version: 1,
      instance,
      repo_root: repoRoot,
      head: '0'.repeat(40),
      main_bundle_sha256: '0'.repeat(64),
      admin_url: adminUrl,
      admin_url_source: 'argument',
      account_profile: 'enterprise',
      pid: process.pid,
      debug_port: 0,
      cdp_ws_url: 'ws://127.0.0.1:9',
      profile_dir: runDir,
      marker,
      user_data_dir: runDir,
      fake_admin_pid: null,
      handler_before: { supported: false, schemes: {} },
      other_instances_at_launch: [],
      started_at: new Date().toISOString(),
    }
    writeFileSync(join(instanceDir, 'session.json'), `${JSON.stringify(session, null, 2)}\n`)
    return instanceDir
  }

  function runSkillImport(args: string[], env: Record<string, string>): { status: number; stdout: string; stderr: string } {
    const proc = spawnSync(process.execPath, [join(import.meta.dir, 'skill-import.ts'), ...args], {
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...process.env, ...env },
    })
    return { status: proc.status ?? -1, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' }
  }

  test('资源登记文件读不到：退出 1 RESOURCES_MISSING，不进场景循环', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol326-runbase-'))
    dirs.push(base)
    makeInstance(base, 931)
    const evidence = join(base, 'external')
    const run = runSkillImport(['run', '--account', 'enterprise', '--instance', '931', '--evidence-dir', evidence], {
      POLO_LIVE_ADMIN_BASE: base,
      POLO_ACCEPTANCE_RESOURCES_FILE: join(base, 'no-such-resources.json'),
      POLO_ACCEPTANCE_FIXTURES_DIR: '',
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { ok: boolean; code?: string }
    expect(line.code).toBe('RESOURCES_MISSING')
    // 循环前早退：场景目录不该被建出来。
    expect(existsSync(join(evidence, 'RAC-D1-01'))).toBe(false)
  })

  test('资源缺 skillImport.projects.a（企业账号需要）：退出 1 RESOURCES_MISSING', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol326-runbase2-'))
    dirs.push(base)
    makeInstance(base, 931)
    const resources = join(base, 'resources.json')
    writeFileSync(resources, `${JSON.stringify({ skillImport: { projects: { personal: 'prj_p' } } })}\n`)
    const run = runSkillImport(['run', '--account', 'enterprise', '--instance', '931', '--evidence-dir', join(base, 'external')], {
      POLO_LIVE_ADMIN_BASE: base,
      POLO_ACCEPTANCE_RESOURCES_FILE: resources,
      POLO_ACCEPTANCE_FIXTURES_DIR: '',
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { code?: string }
    expect(line.code).toBe('RESOURCES_MISSING')
    expect(run.stdout).toContain('skillImport.projects')
  })

  test('资源齐但证据目录没有 fixtures.json：退出 1 FIXTURES_MISSING', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol326-runbase3-'))
    dirs.push(base)
    makeInstance(base, 931)
    const resources = join(base, 'resources.json')
    writeFileSync(resources, `${JSON.stringify({ skillImport: { projects: { a: 'prj_a', b: 'prj_b', personal: 'prj_p' } } })}\n`)
    const run = runSkillImport(['run', '--account', 'enterprise', '--instance', '931', '--evidence-dir', join(base, 'external')], {
      POLO_LIVE_ADMIN_BASE: base,
      POLO_ACCEPTANCE_RESOURCES_FILE: resources,
      POLO_ACCEPTANCE_FIXTURES_DIR: '',
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { code?: string }
    expect(line.code).toBe('FIXTURES_MISSING')
  })

  test('POLO_ACCEPTANCE_FIXTURES_DIR 指向备好的夹具目录：个人账号越过夹具早退（此后因假 ws 连不上退出 1，但没有前置类错误码）', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol326-runbase4-'))
    dirs.push(base)
    makeInstance(base, 931)
    const resources = join(base, 'resources.json')
    writeFileSync(resources, `${JSON.stringify({ skillImport: { projects: { a: 'prj_a', b: 'prj_b', personal: 'prj_p' } } })}\n`)
    const fixturesDir = join(base, 'fixtures-here')
    mkdirSync(fixturesDir, { recursive: true })
    for (const name of FIXTURE_NAMES) writeFileSync(join(fixturesDir, name), 'x')
    // 个人账号名下没有 limits-compare / 超限用例（不依赖 fixtures.json 的内容），
    // 夹具文件齐就能越过前置检查，到连 CDP 一步才因假 ws 地址失败。
    const run = runSkillImport(['run', '--account', 'personal', '--instance', '931', '--evidence-dir', join(base, 'external')], {
      POLO_LIVE_ADMIN_BASE: base,
      POLO_ACCEPTANCE_RESOURCES_FILE: resources,
      POLO_ACCEPTANCE_FIXTURES_DIR: fixturesDir,
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { code?: string; message?: string }
    expect(line.code).not.toBe('RESOURCES_MISSING')
    expect(line.code).not.toBe('FIXTURES_MISSING')
    expect(line.code).not.toBe('FIXTURE_MISSING')
    expect(line.code).not.toBe('LIMITS_SOURCE_NOT_STAGING')
    expect(line.message).toContain('CDP')
  })

  test('假会话 admin_url=127.0.0.1：退出 1 ADMIN_URL_NOT_STAGING，不进场景循环', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol326-runbase5-'))
    dirs.push(base)
    makeInstance(base, 931, 'http://127.0.0.1')
    const evidence = join(base, 'external')
    const run = runSkillImport(['run', '--account', 'enterprise', '--instance', '931', '--evidence-dir', evidence], {
      POLO_LIVE_ADMIN_BASE: base,
      POLO_ACCEPTANCE_RESOURCES_FILE: join(base, 'no-such-resources.json'),
      POLO_ACCEPTANCE_FIXTURES_DIR: '',
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { ok: boolean; code?: string }
    expect(line.code).toBe('ADMIN_URL_NOT_STAGING')
    // 循环前早退：场景目录不该被建出来。
    expect(existsSync(join(evidence, 'RAC-D1-01'))).toBe(false)
  })

  test('临时目录用完删除', () => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
})

describe('夹具集合（五个夹具，顺序与内容如 Plan 第 2 节）', () => {
  test('五个夹具名按 prepare 的键序', () => {
    expect([...FIXTURE_NAMES]).toEqual([
      'acc-basic.zip',
      'acc-space-enterprise.zip',
      'acc-space-personal.zip',
      'acc-legacy.zip',
      'acc-oversize.zip',
    ])
    const set = buildFixtureSet(52428800)
    expect(set.map((f) => f.name)).toEqual([...FIXTURE_NAMES])
  })

  test('acc-basic 平铺两个条目；acc-legacy 一层包裹目录且文档名为 Skill.md；超限包按字节数全零', () => {
    const set = buildFixtureSet(52428800)
    const basic = set.find((f) => f.name === 'acc-basic.zip')
    expect(Object.keys(basic?.entries ?? {}).sort()).toEqual(['SKILL.md', 'references/checklist.md'])
    expect(basic?.entries?.['SKILL.md']).toContain('name: acc-basic')

    const legacy = set.find((f) => f.name === 'acc-legacy.zip')
    expect(Object.keys(legacy?.entries ?? {}).sort()).toEqual(['acc-legacy/Skill.md', 'acc-legacy/references/notes.md'])
    // frontmatter 只有 name 与 description 两行。
    expect(legacy?.entries?.['acc-legacy/Skill.md']?.split('---')[1]?.trim().split('\n')).toEqual([
      'name: acc-legacy',
      'description: 旧格式的验收技能包',
    ])

    const oversize = set.find((f) => f.name === 'acc-oversize.zip')
    expect(oversize?.zeros).toBe(53477376)
    expect(oversize?.entries).toBeUndefined()
  })
})
