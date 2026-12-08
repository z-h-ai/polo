// project-files.ts 纯函数单测（不起客户端）。覆盖 Plan「证明」命令块二第 3 条列的四点：
// 用例文件三条元数据与场景编号齐全；run 只挑 via=run；conclude 对通过的场景不写类别、
// 对未过的写齐四个键；fault-observe 的判据在状态文件与页面读数上的四种组合。
// 另补：夹具内容与记号、prepare 离线子进程、run 的循环前早退（假会话子进程，含
// fake-admin 实例放行地址核对）、conclude 子进程（缺结果与齐备两条路）、夹具删除。
// 运行：bun test apps/electron/e2e/live-admin/journeys/project-files.test.ts
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  BLOCKING_ERROR_CODES,
  SCENARIO_META,
  buildFixtureContents,
  defaultStamp,
  isStagingSessionLike,
  judgeFaultObservation,
  removeFixtureFiles,
  searchStepCode,
  selectRunCases,
  stripExt,
  summarizeConclusions,
  validateClientCases,
  type ClientCase,
  type FixturesFile,
  type FaultPageReading,
  type FaultStateFile,
  type SearchReading,
  type UiScenarioResult,
  type UiStepResult,
} from './project-files.ts'

const CASES_RAW = JSON.parse(readFileSync(join(import.meta.dir, 'cases', 'project-files.json'), 'utf8')) as unknown
const CASES = (CASES_RAW as { cases: ClientCase[] }).cases

function step(passed: boolean, overrides: Partial<UiStepResult> = {}): UiStepResult {
  return {
    name: 'upload',
    passed,
    code: passed ? undefined : 'TOAST_TEXT_MISMATCH',
    dialog_calls: 1,
    toast_type: passed ? 'success' : 'error',
    toast_text: passed ? '文件已上传' : '导入失败',
    screenshot: '01-uploaded.png',
    ...overrides,
  }
}

function scenario(id: string, steps: UiStepResult[]): UiScenarioResult {
  return { scenario_id: id, account: 'enterprise', passed: steps.every((s) => s.passed), steps }
}

const GOOD_READING: FaultPageReading = { row_found: true, processing: 'failed', badge_text: '处理失败，可重试', retry_item_text: '重试索引' }
const GOOD_STATE: FaultStateFile = { assets: { A: { projectId: 'prj_fault', assetId: 'ast_fault_1', name: 'acc-fault-file.txt' } } }

describe('用例文件 cases/project-files.json（三条，元数据照索引脚本取值）', () => {
  test('校验零问题：三条、场景编号齐全（RAC-D2-01/03/05），D2-02 等接口专属场景不在里面', () => {
    expect(validateClientCases(CASES_RAW)).toEqual([])
    expect(CASES.length).toBe(3)
    const scenarioIds = new Set(CASES.flatMap((c) => c.meta.scenario_ids))
    for (const id of ['RAC-D2-01', 'RAC-D2-03', 'RAC-D2-05']) expect(scenarioIds.has(id)).toBe(true)
    expect(scenarioIds.has('RAC-D2-02')).toBe(false)
    expect(scenarioIds.has('RAC-D2-04')).toBe(false)
  })

  test('元数据取值规则：source_card、journey、tiers、pages、check_types、status 与两个 null', () => {
    for (const c of CASES) {
      expect(c.meta.source_card).toBe('POL-327')
      expect(c.meta.journey).toBe('project-file-upload')
      expect(c.meta.pages).toEqual(['project-tab/files'])
      expect(c.meta.check_types).toEqual(['browser'])
      expect(c.meta.status).toBe('draft')
      expect(c.meta.last_passed_commit).toBeNull()
      expect(c.meta.last_run_environment).toBeNull()
      expect(['core-journey', 'full-matrix']).toContain(c.meta.tiers[0])
    }
    expect(CASES.map((c) => c.meta.case_id)).toEqual([
      'ACC-CLIENT-PROJECT-FILES-01',
      'ACC-CLIENT-PROJECT-FILES-02',
      'ACC-CLIENT-PROJECT-FILES-03',
    ])
  })

  test('via 键区分两条 run 与一条 fault-observe；run 条目带 project_key 与 fixture，fault-observe 不带', () => {
    const runCases = CASES.filter((c) => c.via === 'run')
    const foCases = CASES.filter((c) => c.via === 'fault-observe')
    expect(runCases.map((c) => [c.account, c.project_key, c.fixture])).toEqual([
      ['enterprise', 'a', 'enterprise'],
      ['personal', 'personal', 'personal'],
    ])
    expect(runCases.every((c) => c.expect?.toast_text === '文件已上传' && c.expect?.final_processing === 'indexed')).toBe(true)
    expect(foCases).toHaveLength(1)
    expect(foCases[0]?.project_key).toBeUndefined()
    expect(foCases[0]?.fixture).toBeUndefined()
    expect(foCases[0]?.expect).toEqual({ processing: 'failed', badge_text: '处理失败，可重试', retry_item_text: '重试索引' })
  })

  test('损坏的用例文件报出具体问题', () => {
    expect(validateClientCases({ schema_version: 2, cases: [] })).toContain('schema_version 必须是 1')
    expect(validateClientCases(null)).toContain('cases 必须是数组')
    const broken = { schema_version: 1, cases: [{ meta: { case_id: 'X', source_card: 'WRONG' } }] }
    const issues = validateClientCases(broken)
    expect(issues.length).toBeGreaterThan(1)
    expect(issues.join('；')).toContain('缺场景 RAC-D2-01')
  })
})

describe('selectRunCases（run 只挑 via=run 的条目）', () => {
  test('企业账号挑出 RAC-D2-01；个人账号挑出 RAC-D2-05；fault-observe 条目任何账号都不挑', () => {
    expect(selectRunCases(CASES, 'enterprise').map((c) => c.meta.scenario_ids[0])).toEqual(['RAC-D2-01'])
    expect(selectRunCases(CASES, 'personal').map((c) => c.meta.scenario_ids[0])).toEqual(['RAC-D2-05'])
    expect(selectRunCases(CASES, 'enterprise').every((c) => c.via === 'run')).toBe(true)
    // 场景与账号一一对应：RAC-D2-03（fault-observe）不出现在任何账号的 run 清单里。
    const all = [...selectRunCases(CASES, 'enterprise'), ...selectRunCases(CASES, 'personal')]
    expect(all.flatMap((c) => c.meta.scenario_ids)).not.toContain('RAC-D2-03')
  })
})

describe('summarizeConclusions（conclude 汇总规则）', () => {
  const RUN_IDS = ['RAC-D2-01', 'RAC-D2-05']

  test('通过的场景不写 category/origin/blocking/note，证据路径指向 result.json，观察写「搜索框按名称命中」', () => {
    const results: Record<string, UiScenarioResult> = {}
    for (const id of RUN_IDS) {
      results[id] = scenario(id, [
        step(true, { name: 'upload', toast_type: 'success', toast_text: '文件已上传' }),
        step(true, { name: 'indexed', code: undefined, elapsed_seconds: 24, processing: 'indexed' }),
        step(true, { name: 'search', code: undefined, rows: 1 }),
      ])
    }
    const conclusions = summarizeConclusions(results, SCENARIO_META)
    expect(Object.keys(conclusions).sort()).toEqual([...RUN_IDS].sort())
    for (const id of RUN_IDS) {
      const entry = conclusions[id] as Record<string, unknown>
      expect(entry.status).toBe('passed')
      expect(entry.source).toBe('live-product-experience-loop')
      expect('category' in entry).toBe(false)
      expect('origin' in entry).toBe(false)
      expect('blocking' in entry).toBe(false)
      expect('note' in entry).toBe(false)
      expect(entry.evidence).toBe(`external/${id}/result.json`)
      expect(entry.observed).toContain('文件已上传')
      expect(entry.observed).toContain('搜索框按名称命中')
    }
  })

  test('未过的场景写齐四个键：failed、product、pre_existing、blocking；note 带错误码', () => {
    const conclusions = summarizeConclusions({
      'RAC-D2-01': scenario('RAC-D2-01', [
        step(false, { name: 'upload', code: 'UPLOAD_TOAST_MISSING', toast_text: null }),
      ]),
    }, SCENARIO_META)
    const entry = conclusions['RAC-D2-01'] as Record<string, unknown>
    expect(entry.status).toBe('failed')
    expect(entry.category).toBe('product')
    expect(entry.origin).toBe('pre_existing')
    expect(entry.blocking).toBe(true)
    expect(typeof entry.note).toBe('string')
    expect((entry.note as string)).toContain('UPLOAD_TOAST_MISSING')
    expect(entry.evidence).toBe('external/RAC-D2-01/result.json')
  })

  test('任一步未过整场景未过；阻塞类错误码在清单里', () => {
    const conclusions = summarizeConclusions({
      'RAC-D2-05': scenario('RAC-D2-05', [
        step(true, { name: 'upload', toast_text: '文件已上传', toast_type: 'success' }),
        step(false, { name: 'indexed', code: 'INDEXED_TIMEOUT', toast_text: null }),
        step(true, { name: 'search', rows: 1 }),
      ]),
    }, SCENARIO_META)
    expect((conclusions['RAC-D2-05'] as Record<string, unknown>).status).toBe('failed')
    const blocking = BLOCKING_ERROR_CODES as readonly string[]
    for (const code of ['SCREEN_UNEXPECTED', 'PROJECT_CARD_NOT_FOUND', 'FILES_TAB_NOT_FOUND', 'LIBRARY_BLOCKED', 'DIALOG_NOT_REACHED', 'ADMIN_URL_NOT_STAGING']) {
      expect(blocking).toContain(code)
    }
    // 环境条件类：库未就绪 30 秒没出文件面板（run）、状态文件缺键（fault-observe），
    // 与服务端 BLOCKING_UI_ERROR_CODES 同步。
    expect(blocking).toContain('LIBRARY_NOT_FOUND')
    expect(blocking).toContain('STATE_MISSING')
    expect(blocking).toContain('pc_feature_disabled')
    expect(blocking).toContain('pc_library_not_ready')
  })
})

describe('judgeFaultObservation（fault-observe 判据：状态文件与页面读数的组合）', () => {
  test('组合一：状态文件齐 + 页面读数全对 → passed', () => {
    expect(judgeFaultObservation(GOOD_STATE, GOOD_READING)).toEqual({ passed: true, code: null, asset_id: 'ast_fault_1' })
  })

  test('组合二：状态文件缺（assets.A 缺键或整份缺）→ STATE_MISSING，哪怕页面读数全对', () => {
    expect(judgeFaultObservation(null, GOOD_READING).code).toBe('STATE_MISSING')
    expect(judgeFaultObservation({}, GOOD_READING).code).toBe('STATE_MISSING')
    expect(judgeFaultObservation({ assets: { A: { projectId: 'p', assetId: 'a' } } }, GOOD_READING).code).toBe('STATE_MISSING')
  })

  test('组合三：行还在 processing（轮询超时的最后读数）→ PROCESSING_NOT_EXPECTED', () => {
    const reading: FaultPageReading = { ...GOOD_READING, processing: 'processing' }
    const judged = judgeFaultObservation(GOOD_STATE, reading)
    expect(judged.passed).toBe(false)
    expect(judged.code).toBe('PROCESSING_NOT_EXPECTED')
    expect(judged.asset_id).toBe('ast_fault_1')
  })

  test('组合四：状态是 failed 但徽标或菜单项文字不符 → BADGE_TEXT_MISMATCH / RETRY_ITEM_TEXT_MISMATCH；行没找到 → ROW_NOT_FOUND', () => {
    expect(judgeFaultObservation(GOOD_STATE, { ...GOOD_READING, badge_text: '正在准备' }).code).toBe('BADGE_TEXT_MISMATCH')
    expect(judgeFaultObservation(GOOD_STATE, { ...GOOD_READING, retry_item_text: '' }).code).toBe('RETRY_ITEM_TEXT_MISMATCH')
    expect(judgeFaultObservation(GOOD_STATE, { ...GOOD_READING, row_found: false }).code).toBe('ROW_NOT_FOUND')
  })

  test('判据的期望值可被用例的 expect 覆盖；缺省用文案常量', () => {
    expect(judgeFaultObservation(GOOD_STATE, { row_found: true, processing: 'unsupported', badge_text: 'x', retry_item_text: 'y' }, { processing: 'unsupported', badge_text: 'x', retry_item_text: 'y' }).passed).toBe(true)
  })
})

describe('searchStepCode（run 搜索步错误码，映射对齐 README 错误码表）', () => {
  const FILE = 'acc-pf-ui-ent-s.txt'
  const reading = (rows: number, titles: string[], emptyFiltered = false): SearchReading => ({ rows, empty_filtered: emptyFiltered, titles })

  test('恰好一行且是本文件、没有空态：通过（undefined）', () => {
    expect(searchStepCode(reading(1, [FILE]), FILE)).toBeUndefined()
  })

  test('搜索后是空态：SEARCH_EMPTY_FILTERED', () => {
    expect(searchStepCode(reading(0, [], true), FILE)).toBe('SEARCH_EMPTY_FILTERED')
  })

  test('行数不是 1（多行或零行且无空态）：SEARCH_ROWS_UNEXPECTED', () => {
    expect(searchStepCode(reading(2, [FILE, 'acc-pf-ui-ent-old.txt']), FILE)).toBe('SEARCH_ROWS_UNEXPECTED')
    expect(searchStepCode(reading(0, [], false), FILE)).toBe('SEARCH_ROWS_UNEXPECTED')
  })

  test('恰好一行但不是本文件：SEARCH_ROW_MISMATCH', () => {
    expect(searchStepCode(reading(1, ['acc-pf-ui-ent-old.txt']), FILE)).toBe('SEARCH_ROW_MISMATCH')
  })
})

describe('夹具内容与记号', () => {
  test('两个夹具名带记号；内容是中文加检索词且文件名里不出现检索词；几百字节', () => {
    const stamp = '20261208T013000Z-01'
    const set = buildFixtureContents(stamp)
    expect(set.map((f) => f.name)).toEqual([`acc-pf-ui-ent-${stamp}.txt`, `acc-pf-ui-personal-${stamp}.txt`])
    for (const fixture of set) {
      const bytes = Buffer.from(fixture.text, 'utf8')
      expect(bytes.length).toBeGreaterThanOrEqual(200)
      expect(bytes.length).toBeLessThan(1024)
      expect(fixture.text).toContain('检索词')
      // 文件名里不出现检索词：去掉内容里的检索词后，文件名（去扩展名）不在内容里。
      const term = /zebraquokka[a-z0-9]{6}/.exec(fixture.text)?.[0] ?? ''
      expect(term).not.toBe('')
      expect(fixture.name.replace(/\.txt$/, '')).not.toContain(term)
    }
    // 两个夹具的检索词互不相同（每文件一个）。
    const terms = set.map((f) => /zebraquokka[a-z0-9]{6}/.exec(f.text)?.[0])
    expect(terms[0]).not.toBe(terms[1])
  })

  test('stripExt 与 defaultStamp', () => {
    expect(stripExt('acc-pf-ui-ent-20261208T013000Z-01.txt')).toBe('acc-pf-ui-ent-20261208T013000Z-01')
    expect(stripExt('noext')).toBe('noext')
    expect(stripExt('.hidden')).toBe('.hidden')
    expect(defaultStamp()).toMatch(/^\d{8}T\d{6}Z$/)
  })
})

describe('prepare 离线子进程（--stamp teststamp，不联网）', () => {
  test('退出 0；fixtures.json 有 stamp 与 enterprise/personal 两个夹具（名字、路径、sha256）', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol327-prepare-'))
    try {
      const evidence = join(base, 'external')
      const proc = spawnSync(
        process.execPath,
        [join(import.meta.dir, 'project-files.ts'), 'prepare', '--evidence-dir', evidence, '--stamp', 'teststamp'],
        { encoding: 'utf8', timeout: 90_000 },
      )
      expect(proc.status, proc.stderr).toBe(0)
      const fixturesFile = JSON.parse(readFileSync(join(evidence, 'fixtures.json'), 'utf8')) as FixturesFile
      expect(fixturesFile.stamp).toBe('teststamp')
      expect(Object.keys(fixturesFile.fixtures).sort()).toEqual(['enterprise', 'personal'])
      for (const entry of Object.values(fixturesFile.fixtures)) {
        expect(entry.name).toContain('teststamp')
        expect(existsSync(entry.path)).toBe(true)
        const onDisk = readFileSync(entry.path)
        expect(createHash('sha256').update(onDisk).digest('hex')).toBe(entry.sha256)
        expect(onDisk.length).toBe(entry.bytes)
        expect(entry.name.startsWith('acc-pf-ui-')).toBe(true)
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('非法 --stamp 以用法错误退出 2，不写任何文件', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol327-prepare2-'))
    try {
      const proc = spawnSync(
        process.execPath,
        [join(import.meta.dir, 'project-files.ts'), 'prepare', '--evidence-dir', join(base, 'external'), '--stamp', '-bad stamp!'],
        { encoding: 'utf8', timeout: 90_000 },
      )
      expect(proc.status).toBe(2)
      const line = JSON.parse((proc.stdout ?? '').trim().split('\n').pop() ?? '{}') as { code?: string }
      expect(line.code).toBe('USAGE_ERROR')
      expect(existsSync(join(base, 'external'))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('run 的循环前早退（子进程；假会话，不连 CDP 不起客户端）', () => {
  const dirs: string[] = []

  function makeInstance(base: string, instance: number, adminUrl: string, adminUrlSource: 'argument' | 'fake-admin'): string {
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
      admin_url_source: adminUrlSource,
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

  function runJourney(args: string[], env: Record<string, string>): { status: number; stdout: string; stderr: string } {
    const proc = spawnSync(process.execPath, [join(import.meta.dir, 'project-files.ts'), ...args], {
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...process.env, ...env },
    })
    return { status: proc.status ?? -1, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' }
  }

  test('isStagingSessionLike：预发地址与 fake-admin 回环实例放行；argument 的非预发地址与 fake-admin 的非回环地址拒', () => {
    expect(isStagingSessionLike({ admin_url: 'https://staging.admin.z-h-ai.com', admin_url_source: 'argument' })).toBe(true)
    expect(isStagingSessionLike({ admin_url: 'http://127.0.0.1:45678', admin_url_source: 'fake-admin' })).toBe(true)
    expect(isStagingSessionLike({ admin_url: 'http://localhost:45678', admin_url_source: 'fake-admin' })).toBe(true)
    expect(isStagingSessionLike({ admin_url: 'http://[::1]:45678', admin_url_source: 'fake-admin' })).toBe(true)
    expect(isStagingSessionLike({ admin_url: 'http://127.0.0.1:45678', admin_url_source: 'argument' })).toBe(false)
    // fake-admin 实例的地址必须回环：指向别处同样不算可放行的会话。
    expect(isStagingSessionLike({ admin_url: 'https://staging.admin.z-h-ai.com', admin_url_source: 'fake-admin' })).toBe(false)
    expect(isStagingSessionLike({ admin_url: 'http://evil.example.com:45678', admin_url_source: 'fake-admin' })).toBe(false)
    expect(isStagingSessionLike({ admin_url: 'https://evil.example.com', admin_url_source: 'argument' })).toBe(false)
    expect(isStagingSessionLike({ admin_url: 'not-a-url', admin_url_source: 'argument' })).toBe(false)
  })

  test('假会话 admin_url=127.0.0.1（argument）：退出 1 ADMIN_URL_NOT_STAGING，不进场景循环', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol327-runbase1-'))
    dirs.push(base)
    makeInstance(base, 941, 'http://127.0.0.1', 'argument')
    const evidence = join(base, 'external')
    const run = runJourney(['run', '--account', 'enterprise', '--instance', '941', '--evidence-dir', evidence], {
      POLO_LIVE_ADMIN_BASE: base,
      POLO_ACCEPTANCE_RESOURCES_FILE: join(base, 'no-such-resources.json'),
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { ok: boolean; code?: string }
    expect(line.code).toBe('ADMIN_URL_NOT_STAGING')
    expect(existsSync(join(evidence, 'RAC-D2-01'))).toBe(false)
  })

  test('fake-admin 实例放行地址核对，继续走前置：资源缺 projectFiles.projects.a → RESOURCES_MISSING', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol327-runbase2-'))
    dirs.push(base)
    makeInstance(base, 941, 'http://127.0.0.1', 'fake-admin')
    const evidence = join(base, 'external')
    const resources = join(base, 'resources.json')
    writeFileSync(resources, `${JSON.stringify({ projectFiles: { projects: { personal: 'prj_fake_p' } } })}\n`)
    const run = runJourney(['run', '--account', 'enterprise', '--instance', '941', '--evidence-dir', evidence, '--resources', resources], {
      POLO_LIVE_ADMIN_BASE: base,
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { code?: string }
    expect(line.code).toBe('RESOURCES_MISSING')
    expect(run.stdout).toContain('projectFiles.projects')
    expect(existsSync(join(evidence, 'RAC-D2-01'))).toBe(false)
  })

  test('资源齐但证据目录没有 fixtures.json：退出 1 FIXTURES_MISSING', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol327-runbase3-'))
    dirs.push(base)
    makeInstance(base, 941, 'http://127.0.0.1', 'fake-admin')
    const resources = join(base, 'resources.json')
    writeFileSync(resources, `${JSON.stringify({ projectFiles: { projects: { a: 'prj_fake_a', personal: 'prj_fake_p' } } })}\n`)
    const run = runJourney(['run', '--account', 'enterprise', '--instance', '941', '--evidence-dir', join(base, 'external'), '--resources', resources], {
      POLO_LIVE_ADMIN_BASE: base,
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { code?: string }
    expect(line.code).toBe('FIXTURES_MISSING')
  })

  test('fixtures.json 在但夹具文件被删：退出 1 FIXTURE_MISSING', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol327-runbase4-'))
    dirs.push(base)
    makeInstance(base, 941, 'http://127.0.0.1', 'fake-admin')
    const resources = join(base, 'resources.json')
    writeFileSync(resources, `${JSON.stringify({ projectFiles: { projects: { a: 'prj_fake_a', personal: 'prj_fake_p' } } })}\n`)
    const evidence = join(base, 'external')
    mkdirSync(evidence, { recursive: true })
    const fixturesDir = join(base, 'fixtures-here')
    mkdirSync(fixturesDir, { recursive: true })
    const fixturesFile: FixturesFile = {
      schema_version: 1,
      stamp: 'teststamp',
      fixtures_dir: fixturesDir,
      fixtures: {
        enterprise: { name: 'acc-pf-ui-ent-teststamp.txt', path: join(fixturesDir, 'acc-pf-ui-ent-teststamp.txt'), sha256: '0'.repeat(64), bytes: 1 },
        personal: { name: 'acc-pf-ui-personal-teststamp.txt', path: join(fixturesDir, 'acc-pf-ui-personal-teststamp.txt'), sha256: '0'.repeat(64), bytes: 1 },
      },
    }
    writeFileSync(join(evidence, 'fixtures.json'), `${JSON.stringify(fixturesFile, null, 2)}\n`)
    const run = runJourney(['run', '--account', 'enterprise', '--instance', '941', '--evidence-dir', evidence, '--resources', resources], {
      POLO_LIVE_ADMIN_BASE: base,
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { code?: string }
    expect(line.code).toBe('FIXTURE_MISSING')
  })

  test('没有会话文件：退出 1 SESSION_NOT_RUNNING', () => {
    const base = mkdtempSync(join(tmpdir(), 'pol327-runbase5-'))
    dirs.push(base)
    const run = runJourney(['run', '--account', 'enterprise', '--instance', '942', '--evidence-dir', join(base, 'external')], {
      POLO_LIVE_ADMIN_BASE: base,
    })
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { code?: string }
    expect(line.code).toBe('SESSION_NOT_RUNNING')
  })

  test('临时目录用完删除', () => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
})

describe('conclude 子进程（读 run 的全部结果，写 ui-conclusions.json，删夹具）', () => {
  const dirs: string[] = []

  function makeEvidence(withResults: boolean): string {
    const root = mkdtempSync(join(tmpdir(), 'pol327-conclude-'))
    dirs.push(root)
    const external = join(root, 'external')
    mkdirSync(external, { recursive: true })
    const fixturesDir = join(root, 'fixtures-20261208T013000Z-01')
    mkdirSync(fixturesDir, { recursive: true })
    const fixturesFile: FixturesFile = {
      schema_version: 1,
      stamp: '20261208T013000Z-01',
      fixtures_dir: fixturesDir,
      fixtures: {
        enterprise: { name: 'acc-pf-ui-ent-20261208T013000Z-01.txt', path: join(fixturesDir, 'acc-pf-ui-ent-20261208T013000Z-01.txt'), sha256: '0'.repeat(64), bytes: 1 },
        personal: { name: 'acc-pf-ui-personal-20261208T013000Z-01.txt', path: join(fixturesDir, 'acc-pf-ui-personal-20261208T013000Z-01.txt'), sha256: '0'.repeat(64), bytes: 1 },
      },
    }
    writeFileSync(join(external, 'fixtures.json'), `${JSON.stringify(fixturesFile, null, 2)}\n`)
    writeFileSync(join(fixturesDir, 'acc-pf-ui-ent-20261208T013000Z-01.txt'), 'x')
    writeFileSync(join(fixturesDir, 'acc-pf-ui-personal-20261208T013000Z-01.txt'), 'x')
    if (withResults) {
      for (const [scenarioId, account] of [['RAC-D2-01', 'enterprise'], ['RAC-D2-05', 'personal']] as const) {
        mkdirSync(join(external, scenarioId), { recursive: true })
        const result: UiScenarioResult = {
          scenario_id: scenarioId,
          account,
          passed: true,
          steps: [
            step(true, { name: 'upload', toast_type: 'success', toast_text: '文件已上传' }),
            step(true, { name: 'indexed', code: undefined, elapsed_seconds: 30, processing: 'indexed' }),
            step(true, { name: 'search', code: undefined, rows: 1 }),
          ],
        }
        writeFileSync(join(external, scenarioId, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
      }
    }
    return external
  }

  function runConclude(evidenceDir: string): { status: number; stdout: string } {
    const proc = spawnSync(process.execPath, [join(import.meta.dir, 'project-files.ts'), 'conclude', '--evidence-dir', evidenceDir], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    return { status: proc.status ?? -1, stdout: proc.stdout ?? '' }
  }

  test('两个场景的 result.json 齐：退出 0，ui-conclusions.json 写出，夹具目录被删', () => {
    const external = makeEvidence(true)
    const run = runConclude(external)
    expect(run.status, run.stdout).toBe(0)
    const outFile = join(resolve(external, '..'), 'external', 'ui-conclusions.json')
    expect(existsSync(outFile)).toBe(true)
    const conclusions = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, Record<string, unknown>>
    expect(Object.keys(conclusions).sort()).toEqual(['RAC-D2-01', 'RAC-D2-05'])
    expect((conclusions['RAC-D2-01'] as Record<string, unknown>).status).toBe('passed')
    expect((conclusions['RAC-D2-05'] as Record<string, unknown>).status).toBe('passed')
    expect(existsSync(join(resolve(external, '..'), 'fixtures-20261208T013000Z-01'))).toBe(false)
  })

  test('缺 RAC-D2-05 的 result.json：退出 1 CONCLUSIONS_INCOMPLETE，missing 列出场景，不写结论文件', () => {
    const external = makeEvidence(false)
    const run = runConclude(external)
    expect(run.status).toBe(1)
    const line = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as { ok: boolean; code?: string; missing?: string[] }
    expect(line.ok).toBe(false)
    expect(line.code).toBe('CONCLUSIONS_INCOMPLETE')
    expect([...(line.missing ?? [])].sort()).toEqual(['RAC-D2-01', 'RAC-D2-05'])
    expect(existsSync(join(external, 'ui-conclusions.json'))).toBe(false)
  })

  test('临时目录用完删除', () => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
})

describe('removeFixtureFiles（只删登记的夹具文件再 rmdir，不递归强删）', () => {
  function makeFixtures(withExtra: boolean): FixturesFile {
    const dir = mkdtempSync(join(tmpdir(), 'pol327-fixrm-'))
    const names = ['acc-pf-ui-ent-s.txt', 'acc-pf-ui-personal-s.txt']
    for (const name of names) writeFileSync(join(dir, name), 'x')
    if (withExtra) writeFileSync(join(dir, 'extra.txt'), 'keep-me')
    return {
      schema_version: 1,
      stamp: 's',
      fixtures_dir: dir,
      fixtures: Object.fromEntries(names.map((name) => [name.includes('personal') ? 'personal' : 'enterprise', { name, path: join(dir, name), sha256: '0'.repeat(64), bytes: 1 }])),
    }
  }

  test('目录里只有夹具：删净、目录消失', () => {
    const fixtures = makeFixtures(false)
    const outcome = removeFixtureFiles(fixtures)
    expect(outcome).toEqual({ filesGone: true, dirGone: true })
  })

  test('目录里有别的文件：夹具删净、目录保留现场', () => {
    const fixtures = makeFixtures(true)
    const outcome = removeFixtureFiles(fixtures)
    expect(outcome.filesGone).toBe(true)
    expect(outcome.dirGone).toBe(false)
    expect(existsSync(join(fixtures.fixtures_dir, 'extra.txt'))).toBe(true)
    rmSync(fixtures.fixtures_dir, { recursive: true, force: true })
  })
})
