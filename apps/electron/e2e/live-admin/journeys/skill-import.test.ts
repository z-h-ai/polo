// skill-import.ts 纯函数单测（不起客户端）。覆盖 Plan「证明」命令块二第 3 条列的五点：
// 提示原文三档格式；51.0/50.0 MB 原文；conclude 汇总规则（含 RAC-D1-05 两份都过才过）；
// 用例文件七条元数据；launch.ts 源码含对话框拦截键。另补夹具与解析的回归项。
// 运行：bun test apps/electron/e2e/live-admin/journeys/skill-import.test.ts
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  FIXTURE_NAMES,
  OVERSIZE_EXTRA_BYTES,
  buildFixtureSet,
  buildOversizeToast,
  formatSize,
  oversizeBytesFor,
  parseOversizeToast,
  summarizeConclusions,
  validateClientCases,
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
