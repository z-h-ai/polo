// POO-593 U0: unit tests for the release content guard and the
// validation-mode capability table.
//
// NOTE: this file's own source must never contain a line-start conflict
// marker (`<<<`/`>>>` with trailing space), because the guard's self-check
// greps the whole index — including this file. All marker content below is
// generated with String.prototype.repeat.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { load } from 'js-yaml'
import {
  AUDIT_PRODUCING_MODES,
  ExpressionUnsupportedError,
  LEGAL_MODES,
  evaluatePossible,
  resolveEntryValidationModes,
  type ExprValue,
  type WorkflowInputDecl,
} from '../release-validation-modes'
import {
  analyzeValidationModes,
  checkExportsMerge,
  checkExportsStatic,
  dirModeReport,
  extractExportsEntries,
  findDuplicateJsonKeys,
  indexModeReport,
  phaseFromGitFlowEnv,
  runNotesReconciliation,
  runRendererBuild,
  scanConflictMarkersInText,
  type ExportEntry,
  type ReferenceSearch,
  type RunFn,
} from '../release-content-guard'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const FIXTURES = join(import.meta.dir, 'fixtures', 'release-content-guard')
const SHARED_PKG_PATH = join(REPO_ROOT, 'packages', 'shared', 'package.json')
const WORKFLOW_PATH = join(REPO_ROOT, '.github', 'workflows', 'electron-artifact-full.yml')

// generated marker content — never write these literally at line start
const START_MARK = '<'.repeat(7) + ' topic'
const END_MARK = '>'.repeat(7) + ' main'
const SEP_MARK = '='.repeat(7)
const DIFF3_MARK = '|'.repeat(7)

const tmpDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

function gitShow(ref: string, path: string): string {
  const r = spawnSync('git', ['show', `${ref}:${path}`], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(`git show ${ref}:${path} failed: ${r.stderr}`)
  return r.stdout
}

/** true when the object (or `<rev>:<path>` blob) exists locally. */
function gitObjectReadable(rev: string, path?: string): boolean {
  const spec = path === undefined ? `${rev}^{commit}` : `${rev}:${path}`
  return spawnSync('git', ['cat-file', '-e', spec], { cwd: REPO_ROOT }).status === 0
}

/**
 * 应修6：依赖 git 历史的用例先验对象存在——CI checkout 默认 depth=1 拿不到
 * 历史对象，取不到就跳过并打原因；本机（完整克隆）仍全跑。
 */
function skipWhenHistoryMissing(checks: { rev: string; path?: string }[], testName: string): boolean {
  const missing = checks.filter((c) => !gitObjectReadable(c.rev, c.path))
  if (missing.length === 0) return false
  console.warn(`[skip] ${testName}：本地取不到 git 对象（${missing.map((m) => m.rev).join('、')}）——CI 浅克隆（depth=1）会让历史对象缺失，跳过本用例`)
  return true
}

/** 参数化最小 workflow YAML：验证档用例共用（matrix 段由调用方给全）。 */
function workflowYaml(opts: { envMode: string; matrix: string; auditIf?: string }): string {
  return `name: T
on:
  workflow_call:
    inputs:
      bootstrap:
        required: true
        type: boolean
jobs:
  build:
    strategy:
      matrix:
${opts.matrix}
    env:
      POLO_AI_ARTIFACT_VALIDATION_MODE: ${opts.envMode}
    steps:
      - name: Require macOS Developer ID signing audit
        if: ${opts.auditIf ?? "matrix.platform == 'macos'"}
        run: echo ok
`
}

const MACOS_X64_INCLUDE = ['        include:', '          - platform: macos', '            arch: x64', '            updater: true'].join('\n')
const LINUX_X64_INCLUDE = ['        include:', '          - platform: linux', '            arch: x64', '            updater: false'].join('\n')

/** Batched ReferenceSearch over a historical tag tree: one `git grep -z -n -F <tag>`. */
function makeTagReferenceSearch(tag: string): ReferenceSearch {
  return (requests) => {
    const empty = new Map(requests.map((q) => [q.key, [] as string[]]))
    if (requests.length === 0) return empty
    const allPatterns = [...new Set(requests.flatMap((r) => r.patterns))]
    const args = ['grep', '-z', '-n', '-F']
    for (const p of allPatterns) args.push('-e', p)
    args.push(tag)
    const r = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1 << 28 })
    if (r.status === 1) return empty
    if (r.status !== 0) throw new Error(`git grep ${tag} failed: ${r.stderr}`)
    // record shape: newline-terminated `path\0line\0text`; rev-prefixed paths
    const hits: { file: string; text: string }[] = []
    const revPrefix = tag + ':'
    for (const record of r.stdout.split('\n')) {
      if (record === '') continue
      const parts = record.split('\0')
      if (parts.length < 3) continue
      const file = parts[0].startsWith(revPrefix) ? parts[0].slice(revPrefix.length) : parts[0]
      hits.push({ file, text: parts.slice(2).join('\0') })
    }
    const out = new Map<string, string[]>()
    for (const q of requests) {
      out.set(q.key, [...new Set(hits.filter((h) => q.matchPatterns.some((p) => h.text.includes(p))).map((h) => h.file))])
    }
    return out
  }
}

function exportKeysOf(content: string): string[] {
  return extractExportsEntries(content).entries.map((e) => e.key)
}

const BOOTSTRAP_DECL: Record<string, WorkflowInputDecl> = { bootstrap: { type: 'boolean' } }
const DEFAULT_EXPR =
  "matrix.validation_mode || ((matrix.platform == 'macos' && matrix.arch == 'arm64' && 'signing') || (matrix.updater && (inputs.bootstrap && 'bootstrap' || 'full')) || 'smoke')"

// ---------------------------------------------------------------------------
// 检查一：冲突标记
// ---------------------------------------------------------------------------

describe('冲突标记（行扫描）', () => {
  it('开始／结束／diff3 标记各报一条并带行号', () => {
    const text = [START_MARK, 'some context', DIFF3_MARK, 'base version', END_MARK].join('\n')
    const hits = scanConflictMarkersInText(text)
    expect(hits.map((h) => h.kind)).toEqual(['start', 'diff3', 'end'])
    expect(hits.map((h) => h.line)).toEqual([1, 3, 5])
  })

  it('孤立的文档分隔线不报', () => {
    const text = ['# title', SEP_MARK, 'body text'].join('\n')
    expect(scanConflictMarkersInText(text)).toEqual([])
  })

  it('分隔线只在与开始标记同文件成对时计入', () => {
    const text = [START_MARK, 'ours', SEP_MARK, 'theirs', END_MARK].join('\n')
    const hits = scanConflictMarkersInText(text)
    expect(hits.map((h) => h.kind)).toEqual(['start', 'separator-paired', 'end'])
    expect(hits.map((h) => h.line)).toEqual([1, 3, 5])
  })

  it('只有 ||||||| 的 markdown 文件不红（diff3 只在成对语境计入）', () => {
    // 回归（建议7）：markdown 空表格行（全空单元格）恰是行首 7 条竖线
    expect(scanConflictMarkersInText([DIFF3_MARK, 'more'].join('\n'))).toEqual([])
    const dir = makeTempDir('release-guard-diff3-lone-')
    writeFileSync(join(dir, 'table.md'), DIFF3_MARK + '\n')
    const conflict = dirModeReport(dir).findings.filter((f) => f.check === 'conflict-markers')
    expect(conflict).toHaveLength(0)
  })

  it('diff3 与 ======= 在有开始／结尾标记的文件里都计入', () => {
    const text = [START_MARK, 'ours', DIFF3_MARK, 'base', SEP_MARK, 'theirs', END_MARK].join('\n')
    const hits = scanConflictMarkersInText(text)
    expect(hits.map((h) => h.kind)).toEqual(['start', 'diff3', 'separator-paired', 'end'])
    // 只有结尾标记的文件同样成对
    const endOnly = ['x', END_MARK, SEP_MARK, DIFF3_MARK, 'y'].join('\n')
    expect(scanConflictMarkersInText(endOnly).map((h) => h.kind)).toEqual(['end', 'separator-paired', 'diff3'])
  })

  it('干净文本 0 条', () => {
    expect(scanConflictMarkersInText(['plain line', 'another line'].join('\n'))).toEqual([])
  })
})

describe('冲突标记（目录模式）', () => {
  it('带标记的文件红、分隔线文件不连坐、二进制文件跳过', () => {
    const dir = makeTempDir('release-guard-conflict-')
    writeFileSync(join(dir, 'bad.txt'), [START_MARK, 'x'].join('\n'))
    writeFileSync(join(dir, 'divider.md'), ['# doc', SEP_MARK].join('\n'))
    writeFileSync(join(dir, 'binary.bin'), Buffer.concat([Buffer.from([0x00]), Buffer.from(START_MARK)]))
    const report = dirModeReport(dir)
    const conflict = report.findings.filter((f) => f.check === 'conflict-markers')
    expect(conflict).toHaveLength(1)
    expect(conflict[0].file).toBe('bad.txt')
    expect(conflict[0].line).toBe(1)
    expect(conflict[0].problem).toContain('开始标记')
  })

  it('目录里结束标记也红', () => {
    const dir = makeTempDir('release-guard-endmark-')
    writeFileSync(join(dir, 'end.txt'), END_MARK)
    const conflict = dirModeReport(dir).findings.filter((f) => f.check === 'conflict-markers')
    expect(conflict).toHaveLength(1)
    expect(conflict[0].problem).toContain('结束标记')
  })
})

describe('读文件对账（目录模式，建议16）', () => {
  it('二进制 .json 无法检查 → file-read 红（fail-closed）；普通二进制不红', () => {
    const dir = makeTempDir('release-guard-binjson-')
    writeFileSync(join(dir, 'good.json'), '{"a":1}')
    // 二进制 .json：里面藏着会被丢的重复键——按设计跳过检查但必须走红
    writeFileSync(join(dir, 'corrupt.json'), Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from('{"a":1,"a":2}')]))
    writeFileSync(join(dir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d]))
    const report = dirModeReport(dir)
    const recon = report.findings.filter((f) => f.check === 'file-read')
    expect(recon).toHaveLength(1)
    expect(recon[0].problem).toContain('corrupt.json')
    expect(recon[0].problem).not.toContain('icon.png')
    // 二进制 .json 里的重复键没有被静默放过（它没被检查，红来自对账本身）
    expect(report.findings.some((f) => f.check === 'json-duplicate-keys' && f.file === 'corrupt.json')).toBe(false)
  })

  it('全部文件可读可查 → 无 file-read 红（回放绿树不受普通二进制影响）', () => {
    const dir = makeTempDir('release-guard-recon-ok-')
    writeFileSync(join(dir, 'a.json'), '{"x":1}')
    writeFileSync(join(dir, 'asset.bin'), Buffer.from([0x00, 0xff]))
    writeFileSync(join(dir, 'readme.md'), '# ok')
    expect(dirModeReport(dir).findings.filter((f) => f.check === 'file-read')).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 检查二：JSON 重复键
// ---------------------------------------------------------------------------

describe('JSON 重复键', () => {
  it('v0.116.0 夹具报 37 处（每个键恰好 2 次）', () => {
    const file = join(FIXTURES, 'shared-package-v0116-dup-keys.txt')
    const findings = findDuplicateJsonKeys('shared-package-v0116-dup-keys.txt', readFileSync(file, 'utf8'))
    expect(findings).toHaveLength(37)
    for (const f of findings) {
      expect(f.line).toBeGreaterThan(0)
      expect(f.problem).toContain('重复了 2 次')
    }
  })

  it('v0.116.0 夹具锚点：./docs 键在第 53 行首次出现、第 105 行重复', () => {
    const file = join(FIXTURES, 'shared-package-v0116-dup-keys.txt')
    const findings = findDuplicateJsonKeys('x.txt', readFileSync(file, 'utf8'))
    const docs = findings.find((f) => f.problem.includes('键「./docs」'))
    expect(docs).toBeDefined()
    expect(docs!.line).toBe(105)
    expect(docs!.problem).toContain('首次第 53 行')
    expect(docs!.problem).toContain('exports')
  })

  it('v0.121.0 夹具报 1 处 version 键（3 行首次、4 行重复）', () => {
    const file = join(FIXTURES, 'root-package-v0121-dup-version.txt')
    const findings = findDuplicateJsonKeys('root-package-v0121-dup-version.txt', readFileSync(file, 'utf8'))
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toBe('root-package-v0121-dup-version.txt')
    expect(findings[0].line).toBe(4)
    expect(findings[0].problem).toContain('键「version」')
    expect(findings[0].problem).toContain('首次第 3 行')
  })

  it('现行 shared/package.json 干净（0 处）', () => {
    expect(findDuplicateJsonKeys('packages/shared/package.json', readFileSync(SHARED_PKG_PATH, 'utf8'))).toEqual([])
  })

  it('转义键解码后再比较（a.b 与 a\\u002eb 是同一个键）', () => {
    const content = '{"a.b": 1, "a\\u002eb": 2}'
    const findings = findDuplicateJsonKeys('esc.json', content)
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('键「a.b」')
  })

  it('不同层级同名键不算重复', () => {
    const content = '{"a": {"x": 1}, "b": {"x": 2}}'
    expect(findDuplicateJsonKeys('nested.json', content)).toEqual([])
  })

  it('非法 JSON 报红（fail-closed）', () => {
    const findings = findDuplicateJsonKeys('broken.json', '{"a":')
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('JSON 解析失败')
  })
})

describe('JSON 严格文法（根值之后与字面量）', () => {
  it('根值之后还有多余内容：多一个右括号 → 红', () => {
    const findings = findDuplicateJsonKeys('extra-brace.json', '{"a":1}}')
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('根值之后还有多余内容')
  })

  it('两个对象相连 → 红', () => {
    const findings = findDuplicateJsonKeys('two-roots.json', '{"a":1}{"b":2}')
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('根值之后还有多余内容')
  })

  it('字面量拼错（tru）→ 红', () => {
    const findings = findDuplicateJsonKeys('misspell.json', '{"a":tru}')
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('JSON 解析失败')
    expect(findings[0].problem).toContain('tru')
  })

  it('坏数字：前导零 01、悬空指数 1e → 红；合法数字不误报', () => {
    expect(findDuplicateJsonKeys('leading-zero.json', '{"a":01}').length).toBe(1)
    expect(findDuplicateJsonKeys('dangling-exp.json', '{"a":1e}').length).toBe(1)
    expect(findDuplicateJsonKeys('good-numbers.json', '{"a":-1.5e+10,"b":0,"c":0.25}')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 检查三：验证档（能力表）
// ---------------------------------------------------------------------------

describe('验证档（能力表）', () => {
  it('能力表：smoke 不产审计记录', () => {
    expect(LEGAL_MODES).toEqual(['smoke', 'signing', 'full', 'bootstrap'])
    expect(AUDIT_PRODUCING_MODES).toEqual(['signing', 'full', 'bootstrap'])
  })

  it('v0.119.0 夹具红：macos-x64 smoke 腿被审计步覆盖但不产审计', () => {
    const doc = load(readFileSync(join(FIXTURES, 'artifact-workflow-v0119-smoke.txt'), 'utf8'))
    const { findings, plan } = analyzeValidationModes(doc, 'artifact-workflow-v0119-smoke.txt')
    expect(findings).toHaveLength(1)
    expect(findings[0].locator).toBe('include[0] macos/x64')
    expect(findings[0].problem).toContain('smoke')
    expect(findings[0].fix).toContain('signing')
    expect(plan!.legs[0].modes).toEqual(['smoke'])
    expect(plan!.auditCovered).toContain(0)
  })

  // POO-597 合并适配（2026-12-30）：Intel x64 腿恢复后工作流不再有任何
  // validation_mode 覆盖，两条 macos 腿回到 bootstrap/full 阶梯——都在审计
  // 产出行列，不变量「审计步覆盖的腿恒产签名审计」不变；期望形状随工作流
  // 演进更新（旧形状 macos 两条 signing 见 git 历史 POO-593 U4）。
  it('现行工作树工作流全绿：macos 两条 {bootstrap,full}、linux {bootstrap,full}、windows smoke，审计步覆盖两条 macos', () => {
    const doc = load(readFileSync(WORKFLOW_PATH, 'utf8'))
    const { findings, plan } = analyzeValidationModes(doc, WORKFLOW_PATH.slice(REPO_ROOT.length + 1))
    expect(findings).toEqual([])
    expect(plan!.legs.map((l) => l.modes)).toEqual([['bootstrap', 'full'], ['bootstrap', 'full'], ['bootstrap', 'full'], ['smoke']])
    expect(plan!.auditCovered).toEqual([0, 1])
  })

  it('显式 validation_mode 优先于默认表达式', () => {
    const modes = resolveEntryValidationModes({ validation_mode: 'signing', updater: false }, DEFAULT_EXPR, BOOTSTRAP_DECL)
    expect(modes).toEqual(['signing'])
  })

  it('求值器：inputs.bootstrap 按 {true,false} 枚举（结果不唯一时全在合法集才过）', () => {
    const updaterTrue = evaluatePossible("(matrix.updater && (inputs.bootstrap && 'bootstrap' || 'full')) || 'smoke'", {
      matrix: { updater: true },
      inputDecls: BOOTSTRAP_DECL,
    })
    expect(updaterTrue).toEqual(['bootstrap', 'full'])
    const updaterFalse = evaluatePossible("(matrix.updater && (inputs.bootstrap && 'bootstrap' || 'full')) || 'smoke'", {
      matrix: { updater: false },
      inputDecls: BOOTSTRAP_DECL,
    })
    expect(updaterFalse).toEqual(['smoke'])
  })

  it('求值器：字符串字面量、括号与 ==/!=', () => {
    expect(evaluatePossible("(matrix.platform == 'macos')", { matrix: { platform: 'macos' }, inputDecls: {} })).toEqual([true])
    expect(evaluatePossible("matrix.platform != 'macos'", { matrix: { platform: 'macos' }, inputDecls: {} })).toEqual([false])
    expect(evaluatePossible("((matrix.platform == 'macos') && 'signing')", { matrix: { platform: 'macos' }, inputDecls: {} })).toEqual(['signing'])
  })

  it('求值器：不支持的语法直接报红并说明缺什么', () => {
    expect(() => evaluatePossible('!matrix.updater', { matrix: { updater: true }, inputDecls: {} })).toThrow(ExpressionUnsupportedError)
    try {
      evaluatePossible("github.event_name == 'push'", { matrix: {}, inputDecls: {} })
      throw new Error('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(ExpressionUnsupportedError)
      expect((err as Error).message).toContain('github')
    }
  })

  it('求值器：未声明的 inputs 引用报红', () => {
    expect(() => evaluatePossible("inputs.bootstrap && 'x'", { matrix: {}, inputDecls: {} })).toThrow(/bootstrap/)
  })

  it('缺失的 matrix 字段按空串处理（GitHub 语义）', () => {
    const modes = evaluatePossible(DEFAULT_EXPR, { matrix: { platform: 'linux', updater: false }, inputDecls: BOOTSTRAP_DECL })
    expect(modes).toEqual(['smoke'])
    expect(modes.every((m: ExprValue) => typeof m === 'string')).toBe(true)
  })

  it('阻断2：macos 腿 env 写 ${{ matrix.updater }} 求出布尔 → (a)(b) 都红', () => {
    const doc = load(workflowYaml({ envMode: '${{ matrix.updater }}', matrix: MACOS_X64_INCLUDE }))
    const { findings, plan } = analyzeValidationModes(doc, 'wf.yml')
    expect(plan!.legs[0].modes).toEqual([true])
    // 不变量 (a)（∈合法集）与 (b)（审计覆盖集）都必须红
    expect(findings).toHaveLength(2)
    expect(findings.every((f) => f.locator === 'include[0] macos/x64')).toBe(true)
    expect(findings.some((f) => f.problem.includes('非字符串') && f.problem.includes('合法集'))).toBe(true)
    expect(findings.some((f) => f.problem.includes('非字符串结果') && f.problem.includes('签名审计'))).toBe(true)
  })

  it('阻断2：去掉 || smoke 兜底，linux 腿求出 false → 红（不被审计覆盖只红 (a)）', () => {
    const expr = "matrix.validation_mode || ((matrix.platform == 'macos' && matrix.arch == 'arm64' && 'signing') || (matrix.updater && (inputs.bootstrap && 'bootstrap' || 'full')))"
    const doc = load(workflowYaml({ envMode: `\${{ ${expr} }}`, matrix: LINUX_X64_INCLUDE }))
    const { findings } = analyzeValidationModes(doc, 'wf.yml')
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('非字符串')
    expect(findings[0].problem).toContain('false')
  })

  it('应修3：模式表达式引用非 boolean input → ExpressionUnsupportedError', () => {
    const decls = { mode: { type: 'string', default: 'smoke' } } as Record<string, WorkflowInputDecl>
    expect(() => evaluatePossible("inputs.mode || 'smoke'", { matrix: {}, inputDecls: decls })).toThrow(ExpressionUnsupportedError)
    expect(() => evaluatePossible("inputs.mode || 'smoke'", { matrix: {}, inputDecls: decls })).toThrow(/不是 boolean/)
    expect(() => resolveEntryValidationModes({ updater: true }, "inputs.mode || 'smoke'", decls)).toThrow(ExpressionUnsupportedError)
  })

  it('建议8：env 值不带 ${{ }} 按字面量（signing 不再报「不支持的记号」）', () => {
    const doc = load(workflowYaml({ envMode: 'signing', matrix: MACOS_X64_INCLUDE }))
    const { findings, plan } = analyzeValidationModes(doc, 'wf.yml')
    expect(findings).toEqual([])
    expect(plan!.legs[0].modes).toEqual(['signing'])
    // 字面量越界同样红（字面量也是要过合法集核对的模式）
    const bad = load(workflowYaml({ envMode: 'debug', matrix: LINUX_X64_INCLUDE }))
    const badResult = analyzeValidationModes(bad, 'wf.yml')
    expect(badResult.findings.length).toBeGreaterThan(0)
    expect(badResult.findings[0].problem).toContain('debug')
  })

  it('建议9：matrix 出现 include 以外的键（exclude）→ 结构红（fail-closed）', () => {
    const matrix = MACOS_X64_INCLUDE + '\n        exclude:\n          - platform: windows'
    const { findings, plan } = analyzeValidationModes(load(workflowYaml({ envMode: "${{ 'smoke' }}", matrix })), 'wf.yml')
    expect(plan).toBeNull()
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('exclude')
  })
})

// ---------------------------------------------------------------------------
// 检查四：出口表
// ---------------------------------------------------------------------------

describe('出口表（静态条）', () => {
  it('现行 exports：全部字面量目标存在（0 缺失），数量按当前树推导（建议18）', () => {
    const { entries } = extractExportsEntries(readFileSync(SHARED_PKG_PATH, 'utf8'))
    const res = checkExportsStatic(entries, (treePath) => existsSync(join(REPO_ROOT, treePath)))
    const expected = entries.filter((e) => e.strValue !== null && e.strValue.startsWith('./src/') && !e.strValue.includes('*') && e.key.startsWith('.')).length
    expect(res.checked).toBe(expected)
    expect(expected).toBeGreaterThanOrEqual(50)
    expect(res.findings).toEqual([])
  })

  it('临时目录：指向不存在文件的条目红；通配与条件对象不计入', () => {
    const dir = makeTempDir('release-guard-exports-')
    const sharedDir = join(dir, 'packages', 'shared', 'src')
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(sharedDir, 'ok.ts'), 'export {}\n')
    writeFileSync(join(sharedDir, 'index.ts'), 'export {}\n')
    writeFileSync(join(dir, 'packages', 'shared', 'package.json'), JSON.stringify({
      name: '@polo-ai/shared',
      exports: {
        './ok': './src/ok.ts',
        './nope': './src/missing.ts',
        '.': './src/index.ts',
        './wild': './src/w*.ts',
        './cond': { node: './dist/x.cjs' },
      },
    }))
    const { entries } = extractExportsEntries(readFileSync(join(dir, 'packages', 'shared', 'package.json'), 'utf8'))
    const res = checkExportsStatic(entries, (treePath) => existsSync(join(dir, treePath)))
    expect(res.checked).toBe(3) // ./ok、./nope、.（通配与条件对象跳过）
    expect(res.findings).toHaveLength(1)
    expect(res.findings[0].locator).toBe('./nope')
    expect(res.findings[0].problem).toContain('packages/shared/src/missing.ts')
  })
})

describe('出口表（合并时）', () => {
  it('v0.115.0 相对第一父提交丢 ./sessions/permission-state-codec（结果树仍有引用，含渲染层）→ 红', () => {
    if (skipWhenHistoryMissing([{ rev: '83230fbea', path: 'packages/shared/package.json' }, { rev: 'v0.115.0', path: 'packages/shared/package.json' }], 'v0.115.0 丢键')) return
    const sources = [{ label: '83230fbea', keys: exportKeysOf(gitShow('83230fbea', 'packages/shared/package.json')) }]
    const resultEntries: ExportEntry[] = extractExportsEntries(gitShow('v0.115.0', 'packages/shared/package.json')).entries
    const { lost, findings } = checkExportsMerge({ sources, resultEntries, searchReferences: makeTagReferenceSearch('v0.115.0') })
    expect(lost.map((l) => l.key)).toEqual(['./sessions/permission-state-codec'])
    expect(lost[0].referencedInResult).toBe(true)
    expect(lost[0].rendererRelated).toBe(true) // apps/electron/src/renderer/components/automations/types.ts
    expect(findings).toHaveLength(1)
    expect(findings[0].problem).toContain('./sessions/permission-state-codec')
    expect(findings[0].problem).toContain('渲染层')
  })

  it('v0.117.0 相对第一父提交丢 53 键（含 ./interceptor）→ 红', () => {
    if (skipWhenHistoryMissing([{ rev: '94eb8c3e8', path: 'packages/shared/package.json' }, { rev: 'v0.117.0', path: 'packages/shared/package.json' }], 'v0.117.0 丢 53 键')) return
    const sources = [{ label: '94eb8c3e8', keys: exportKeysOf(gitShow('94eb8c3e8', 'packages/shared/package.json')) }]
    const resultEntries: ExportEntry[] = extractExportsEntries(gitShow('v0.117.0', 'packages/shared/package.json')).entries
    const { lost, findings } = checkExportsMerge({ sources, resultEntries, searchReferences: makeTagReferenceSearch('v0.117.0') })
    expect(lost).toHaveLength(53)
    expect(lost.map((l) => l.key)).toContain('./interceptor')
    expect(findings.length).toBeGreaterThan(0)
    expect(findings.length).toBeLessThan(53) // 未被引用的丢失键豁免
  }, 60_000)

  it('v0.123.0 相对第一父提交丢 0 键 → 绿', () => {
    if (skipWhenHistoryMissing([{ rev: 'v0.123.0', path: 'packages/shared/package.json' }, { rev: 'v0.123.0^', path: 'packages/shared/package.json' }], 'v0.123.0 对照组')) return
    const sources = [{ label: 'v0.123.0^', keys: exportKeysOf(gitShow('v0.123.0^', 'packages/shared/package.json')) }]
    const resultEntries: ExportEntry[] = extractExportsEntries(gitShow('v0.123.0', 'packages/shared/package.json')).entries
    const { lost, findings } = checkExportsMerge({ sources, resultEntries, searchReferences: makeTagReferenceSearch('v0.123.0') })
    expect(lost).toEqual([])
    expect(findings).toEqual([])
  })

  it('结果树无引用的丢失键豁免（不红，只记录）', () => {
    const { lost, findings } = checkExportsMerge({
      sources: [{ label: 'src', keys: ['./gone'] }],
      resultEntries: [{ key: './stay', keyLine: 3, strValue: './src/stay.ts' }],
      searchReferences: (requests) => new Map(requests.map((q) => [q.key, []])),
    })
    expect(lost).toHaveLength(1)
    expect(lost[0].referencedInResult).toBe(false)
    expect(findings).toEqual([])
  })

  it('渲染层相关丢失键排在最前', () => {
    const { findings } = checkExportsMerge({
      sources: [{ label: 'src', keys: ['./aaa', './zzz-renderer'] }],
      resultEntries: [],
      searchReferences: (requests) => new Map(requests.map((q) => [q.key, q.key === './zzz-renderer' ? ['apps/electron/src/renderer/main.ts'] : ['packages/server/src/x.ts']])),
    })
    expect(findings).toHaveLength(2)
    expect(findings[0].locator).toBe('./zzz-renderer')
    expect(findings[0].problem).toContain('渲染层')
  })

  it('应修5：来处 exports 解析失败 → 红（不得当空键集）', async () => {
    // HEAD（main）的 package.json 是坏的（尾逗号），且它有会被丢的键 ./gone；
    // 发布分支 other 的包完好并有 ./gone；索引里的结果包丢了 ./gone 且无引用。
    // 修复前来处坏包被当成空键集 → 静默放过；修复后必须红。
    const repo = makeTempDir('release-guard-repo-srcparse-')
    const git = (args: string[]): void => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
    }
    git(['init', '-q', '-b', 'main'])
    git(['config', 'user.email', 'guard-test@example.invalid'])
    git(['config', 'user.name', 'guard-test'])
    mkdirSync(join(repo, 'packages/shared/src'), { recursive: true })
    writeFileSync(join(repo, 'packages/shared/src/index.ts'), 'export {}\n')
    // HEAD 一侧：malformed（尾逗号）且含 ./gone
    writeFileSync(join(repo, 'packages/shared/package.json'), '{"name":"@polo-ai/shared","exports":{"./index":"./src/index.ts","./gone":"./src/index.ts",}}\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'base with malformed exports'])
    git(['checkout', '-qb', 'other'])
    writeFileSync(join(repo, 'packages/shared/package.json'), '{"name":"@polo-ai/shared","exports":{"./index":"./src/index.ts","./gone":"./src/index.ts"}}\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'branch fixes exports'])
    git(['checkout', '-q', 'main'])
    // 结果树（索引）：丢 ./gone
    writeFileSync(join(repo, 'packages/shared/package.json'), '{"name":"@polo-ai/shared","exports":{"./index":"./src/index.ts"}}\n')
    git(['add', 'packages/shared/package.json'])

    const report = await indexModeReport(repo, { phase: 'merged', releaseBranch: 'other' })
    const mergeFindings = report.findings.filter((f) => f.check === 'exports-merge')
    expect(mergeFindings.length).toBeGreaterThan(0)
    expect(mergeFindings.some((f) => f.problem.includes('解析失败'))).toBe(true)
    // 铁证：不是「丢键」的形，而是来处解析失败的红
    expect(mergeFindings.some((f) => f.problem.includes('HEAD'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 检查一/二/三/四 合体：check 模式的索引语义（临时 git 仓）
// ---------------------------------------------------------------------------

const MINIMAL_WORKFLOW = `name: Minimal
on:
  workflow_call:
    inputs:
      bootstrap:
        required: true
        type: boolean
jobs:
  build:
    strategy:
      matrix:
        include:
          - platform: linux
            arch: x64
            updater: true
    env:
      POLO_AI_ARTIFACT_VALIDATION_MODE: $\{{ matrix.validation_mode || ((matrix.platform == 'macos' && matrix.arch == 'arm64' && 'signing') || (matrix.updater && (inputs.bootstrap && 'bootstrap' || 'full')) || 'smoke') }}
    steps:
      - name: Require macOS Developer ID signing audit
        if: matrix.platform == 'macos'
        run: echo ok
`

async function stageTempRepo(): Promise<string> {
  const repo = makeTempDir('release-guard-repo-')
  const git = (args: string[]): void => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  }
  git(['init', '-q'])
  writeFileSync(join(repo, 'good.txt'), 'hello\n')
  mkdirSync(join(repo, 'packages/shared/src'), { recursive: true })
  writeFileSync(join(repo, 'packages/shared/src/index.ts'), 'export {}\n')
  writeFileSync(join(repo, 'packages/shared/package.json'), '{"name":"@polo-ai/shared","version":"0.0.0","exports":{"./index":"./src/index.ts"}}\n')
  writeFileSync(join(repo, 'broken.json'), '{"dup":1,"dup":2}\n')
  writeFileSync(join(repo, 'conflict.txt'), [START_MARK, 'content'].join('\n') + '\n')
  mkdirSync(join(repo, '.github/workflows'), { recursive: true })
  writeFileSync(join(repo, '.github/workflows/electron-artifact-full.yml'), MINIMAL_WORKFLOW)
  git(['add', '-A'])
  return repo
}

describe('check 模式（索引语义，临时 git 仓）', () => {
  it('已暂存的坏文件红；未暂存改动与未跟踪文件不影响结果', async () => {
    const repo = await stageTempRepo()
    const report = await indexModeReport(repo, { phase: 'static' })
    const checks = (name: string): number => report.findings.filter((f) => f.check === name).length
    expect(checks('json-duplicate-keys')).toBe(1)
    expect(report.findings.find((f) => f.check === 'json-duplicate-keys')!.file).toBe('broken.json')
    expect(checks('conflict-markers')).toBe(1)
    const conflictFinding = report.findings.find((f) => f.check === 'conflict-markers')!
    expect(conflictFinding.file).toBe('conflict.txt')
    expect(conflictFinding.line).toBe(1)
    expect(checks('validation-modes')).toBe(0)
    expect(checks('exports-static')).toBe(0)
    expect(report.meta.exportsStaticChecked).toBe(1)
    expect(report.meta.jsonFilesScanned).toBe(2) // packages/shared/package.json + broken.json

    // 未暂存：加重 broken.json 的重复键；conflict.txt 加结束标记行（不 add）
    writeFileSync(join(repo, 'broken.json'), '{"dup":1,"dup":2,"dup":3}\n')
    writeFileSync(join(repo, 'conflict.txt'), [START_MARK, 'content', END_MARK].join('\n') + '\n')
    // 未跟踪：一个坏 JSON（永远不该被看见）
    writeFileSync(join(repo, 'untracked-bad.json'), '{"u":1,"u":2}\n')

    const report2 = await indexModeReport(repo, { phase: 'static' })
    const dup2 = report2.findings.filter((f) => f.check === 'json-duplicate-keys' && f.file === 'broken.json')
    expect(dup2).toHaveLength(1)
    expect(dup2[0].problem).toContain('重复了 2 次') // 索引里还是旧内容，不是 3 次
    expect(report2.findings.find((f) => f.check === 'conflict-markers')!.line).toBe(1) // 索引里没有结束标记行
    expect(report2.findings.some((f) => (f.file ?? '').includes('untracked-bad.json'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 阶段判定：GIT_FLOW_RELEASE_BRANCH（建议10）
// ---------------------------------------------------------------------------

describe('阶段判定（GIT_FLOW_RELEASE_BRANCH）', () => {
  it('未定义＝静态；空串＝合并后（无分支名）；非空＝合并后带分支', () => {
    expect(phaseFromGitFlowEnv(undefined)).toEqual({ phase: 'static' })
    expect(phaseFromGitFlowEnv('')).toEqual({ phase: 'merged', releaseBranch: undefined })
    expect(phaseFromGitFlowEnv('rel/v0.9.9')).toEqual({ phase: 'merged', releaseBranch: 'rel/v0.9.9' })
  })

  it('CLI 空串走合并后路径：exports-merge 因分支取不到而红（断言走的是合并后）', async () => {
    const repo = await stageTempRepo()
    const r = spawnSync('bun', [join(REPO_ROOT, 'scripts', 'release-content-guard.ts'), 'check', '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_FLOW_RELEASE_BRANCH: '' },
      timeout: 120_000,
    })
    // 有（哪怕空串）＝合并后
    expect(r.stdout).toContain('"phase": "merged"')
    // 合并后但没有分支名 → 出口表合并比对红（fail-closed）
    expect(r.stdout).toContain('出口表合并')
    expect(r.status).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 守卫对自身树跑绿
// ---------------------------------------------------------------------------

describe('守卫对自身树跑绿', () => {
  it('当前工作树索引：静态四查 0 命中（数量按当前树推导，建议18）', async () => {
    const report = await indexModeReport(REPO_ROOT, { phase: 'static' })
    expect(report.findings).toEqual([])
    const { entries } = extractExportsEntries(readFileSync(SHARED_PKG_PATH, 'utf8'))
    const expectedExports = entries.filter((e) => e.strValue !== null && e.strValue.startsWith('./src/') && !e.strValue.includes('*') && e.key.startsWith('.')).length
    expect(report.meta.exportsStaticChecked).toBe(expectedExports)
    const workflowDoc = load(readFileSync(WORKFLOW_PATH, 'utf8')) as { jobs?: { build?: { strategy?: { matrix?: { include?: Record<string, unknown>[] } } } } }
    const include = workflowDoc.jobs?.build?.strategy?.matrix?.include ?? []
    expect(report.meta.matrixLegs).toBe(include.length)
    expect(report.meta.matrixLegs).toBeGreaterThanOrEqual(4)
    const macosLegs = include.filter((e) => e.platform === 'macos').length
    expect(report.meta.auditCoveredLegs).toBe(macosLegs)
  }, 60_000)
})

// ---------------------------------------------------------------------------
// 三态防御：检查五（渲染层打包）与检查六（发布说明对账）的可注入路径
// ---------------------------------------------------------------------------

/** 共用 mock run：对账链路的 git/online_version 应答可编程（模块级，多个 describe 共用）。 */
function fakeNotesRun(captured: { cmd: string[]; env: Record<string, string> | undefined }[], notesStatus: number | null, notesStdout: string, timedOut = false): RunFn {
  return (cmd, opts) => {
    captured.push({ cmd, env: opts?.env })
    if (cmd[0] === 'bash') return { status: 0, stdout: '1.2.2\n', stderr: '' } // .release-lane.json online_version
    if (cmd[0] === 'git') {
      const ref = cmd[cmd.length - 1]
      if (cmd[1] === 'rev-parse') {
        if (ref === 'v1.2.2^{commit}') return { status: 0, stdout: 'a'.repeat(40) + '\n', stderr: '' }
        if (ref === 'refs/heads/rel/branch') return { status: 0, stdout: 'b'.repeat(40) + '\n', stderr: '' }
        return { status: 1, stdout: '', stderr: '' }
      }
      if (cmd[1] === 'write-tree') return { status: 0, stdout: 'c'.repeat(40) + '\n', stderr: '' }
    }
    if (cmd[0] === 'bun') return { status: notesStatus, stdout: notesStdout, stderr: '', timedOut }
    return { status: 0, stdout: '', stderr: '' }
  }
}

function makeReconRoot(): string {
  const root = makeTempDir('release-guard-notes-')
  writeFileSync(join(root, 'package.json'), '{"name":"polo","version":"9.9.9"}\n')
  writeFileSync(join(root, '.release-lane.json'), '{"online_version":["bash","-c","echo 1.2.2"]}\n')
  return root
}

describe('检查五：渲染层真实打包（mock run）', () => {
  it('无 node_modules：打印未执行，不红', () => {
    const dir = makeTempDir('release-guard-renderer-none-')
    const res = runRendererBuild({ root: dir })
    expect(res.finding).toBeUndefined()
    expect(res.notes[0].message).toContain('未执行')
    expect(res.notes[0].message).toContain('无依赖目录')
  })

  it('有 node_modules 且打包失败：红，全量日志落盘（logDir 内）', () => {
    const dir = makeTempDir('release-guard-renderer-fail-')
    const logDir = makeTempDir('release-guard-renderer-log-')
    mkdirSync(join(dir, 'node_modules'))
    const run: RunFn = () => ({ status: 1, stdout: '', stderr: 'boom: renderer broke' })
    const res = runRendererBuild({ root: dir, run, logDir })
    expect(res.finding).toBeDefined()
    expect(res.finding!.problem).toContain('渲染层真实打包失败')
    expect(res.logPath).toBeDefined()
    expect(res.logPath!.startsWith(logDir)).toBe(true)
    expect(existsSync(res.logPath!)).toBe(true)
    expect(readFileSync(res.logPath!, 'utf8')).toContain('boom')
  })

  it('有 node_modules 且打包通过：不红，报日志路径', () => {
    const dir = makeTempDir('release-guard-renderer-ok-')
    const logDir = makeTempDir('release-guard-renderer-log-ok-')
    mkdirSync(join(dir, 'node_modules'))
    const res = runRendererBuild({ root: dir, run: () => ({ status: 0, stdout: 'done', stderr: '' }), logDir })
    expect(res.finding).toBeUndefined()
    expect(res.notes[0].message).toContain('通过')
    expect(res.logPath!.startsWith(logDir)).toBe(true)
  })

  it('打包超时（timedOut）＝未执行，不红（建议11）', () => {
    const dir = makeTempDir('release-guard-renderer-timeout-')
    const logDir = makeTempDir('release-guard-renderer-log-timeout-')
    mkdirSync(join(dir, 'node_modules'))
    const run: RunFn = () => ({ status: null, stdout: '', stderr: '', timedOut: true })
    const res = runRendererBuild({ root: dir, run, logDir })
    expect(res.finding).toBeUndefined()
    expect(res.notes[0].message).toContain('未执行')
    expect(res.notes[0].message).toContain('超时')
  })
})

describe('检查六：发布说明对账（mock run，不真调外部脚本）', () => {
  it('对账脚本不认识新旗标（退出非 0、输出非 JSON）→ 打印未执行，不红', () => {
    const captured: { cmd: string[]; env: Record<string, string> | undefined }[] = []
    const reconRoot = makeReconRoot()
    const res = runNotesReconciliation({
      root: reconRoot,
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun(captured, 1, 'error: unknown option --diff-tree'),
    })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('未执行') && n.message.includes('对账脚本未升级'))).toBe(true)
    // POO-593 U6 旗标契约全部传到位：脚本路径锚定守卫自身目录（不依赖 cwd），
    // --config 指向 root 的发号机制配置（与守卫读 online_version 同一份）。
    const notesCall = captured.find((c) => c.cmd[0] === 'bun')!
    expect(notesCall.cmd).toEqual([
      'bun',
      join(REPO_ROOT, 'scripts', 'release-notes-check.ts'),
      'check',
      '--tag',
      'v9.9.9',
      '--release-branch',
      'rel/branch',
      '--commit',
      'b'.repeat(40),
      '--diff-tree',
      'c'.repeat(40),
      '--base',
      'v1.2.2',
      '--config',
      join(reconRoot, '.release-lane.json'),
      '--json',
    ])
    expect(notesCall.env!.RELEASE_NOTES).toBe('release: 9.9.9 notes')
  })

  it('升级后的对账脚本拒绝（退出非 0 但输出可解析 JSON）→ 红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun([], 1, '{"result":"refuse","missing":["POO-1"]}'),
    })
    expect(res.finding).toBeDefined()
    expect(res.finding!.problem).toContain('发布说明对账不通过')
    expect(res.finding!.problem).toContain('POO-1')
  })

  it('三态 status=pass（退出 0）→ 打绿不红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun([], 0, '{"status":"pass"}'),
    })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('发布说明对账：通过'))).toBe(true)
  })

  it('三态 status=hint（退出 0）→ ⚠ 提示≠通过，不红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun([], 0, '{"status":"hint","reason":"卡 POO-9 无随车差异"}'),
    })
    expect(res.finding).toBeUndefined()
    const note = res.notes.find((n) => n.message.includes('提示≠通过'))
    expect(note).toBeDefined()
    expect(note!.message).toContain('POO-9')
  })

  it('三态 status=skip（退出 0）→ ⚠ 不可判，不红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun([], 0, '{"status":"skip","reason":"读不到基线"}'),
    })
    expect(res.finding).toBeUndefined()
    const note = res.notes.find((n) => n.message.includes('不可判'))
    expect(note).toBeDefined()
    expect(note!.message).toContain('读不到基线')
  })

  it('三态：认识的 status 字段都没有（未知形状）→ 「未执行：对账输出不认识」不红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun([], 0, '{"result":"pass","verdict":"ok"}'),
    })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('未执行') && n.message.includes('对账输出不认识'))).toBe(true)
  })

  it('建议12：缺 RELEASE_NOTES → 「未执行：发版工具未升级」，不照跑对账脚本', () => {
    const captured: { cmd: string[]; env: Record<string, string> | undefined }[] = []
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: {},
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun(captured, 0, '{"status":"pass"}'),
    })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('未执行') && n.message.includes('发版工具未升级'))).toBe(true)
    // 不照跑：对账脚本一次都没被调（旧脚本会回退读 HEAD 提交信息，语义不对）
    expect(captured.some((c) => c.cmd[0] === 'bun')).toBe(false)
  })

  it('建议11：对账脚本超时 → 未执行，不红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      logDir: makeTempDir('release-guard-notes-log-'),
      run: fakeNotesRun([], null, '', true),
    })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('未执行') && n.message.includes('超时'))).toBe(true)
  })

  it('线上前序版本命令失败 → 未执行，不红', () => {
    const run: RunFn = (cmd) => {
      if (cmd[0] === 'bash') return { status: 1, stdout: '', stderr: 'network down' }
      return { status: 0, stdout: 'x'.repeat(40) + '\n', stderr: '' }
    }
    const res = runNotesReconciliation({ root: makeReconRoot(), releaseBranch: 'rel/branch', env: { RELEASE_NOTES: 'notes' }, logDir: makeTempDir('release-guard-notes-log-'), run })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('未执行') && n.message.includes('线上前序版本'))).toBe(true)
  })

  it('git write-tree 失败（索引未合并）→ 红（fail-closed）', () => {
    const run: RunFn = (cmd) => {
      if (cmd[0] === 'bash') return { status: 0, stdout: '1.2.2\n', stderr: '' }
      if (cmd[0] === 'git' && cmd[1] === 'rev-parse' && cmd[cmd.length - 1] === 'v1.2.2^{commit}') return { status: 0, stdout: 'a'.repeat(40), stderr: '' }
      if (cmd[0] === 'git' && cmd[1] === 'rev-parse' && cmd[cmd.length - 1] === 'refs/heads/rel/branch') return { status: 0, stdout: 'b'.repeat(40), stderr: '' }
      if (cmd[0] === 'git' && cmd[1] === 'write-tree') return { status: 128, stdout: '', stderr: 'error: Unmerged paths.' }
      return { status: 0, stdout: '', stderr: '' }
    }
    const res = runNotesReconciliation({ root: makeReconRoot(), releaseBranch: 'rel/branch', env: { RELEASE_NOTES: 'notes' }, logDir: makeTempDir('release-guard-notes-log-'), run })
    expect(res.finding).toBeDefined()
    expect(res.finding!.problem).toContain('write-tree')
  })
})

// ---------------------------------------------------------------------------
// U6 集成：合并后阶段走真实对账子进程（临时 git 仓，不经 mock run）
// ---------------------------------------------------------------------------

/**
 * 造一个「发号前」临时仓：历史发布 v1.0.1／v1.0.2（tag＋发布分支都在，
 * v1.0.2 经提交主题归组通过 → 校准成立），当前班 v1.0.3 已 squash 到 main
 * 但未打 tag——正是发号器合并后、提交与打 tag 前的仓库形态。分支上的卡号
 * 提交钉在过去时间（与 release-notes-check.test.ts 的 PAST_DATES 同理：同秒
 * 提交会被历史校准的时间过滤排除，校准必须 deterministically 通过）。
 *
 * opts.historicGhostCard：给 v1.0.2 的 tag 说明塞一张幽灵卡，让该 tag 在
 * 校准回放里计拦（replay.blocked=1）→ 当前班的拒绝降级为 hint，用来测
 * ⚠ 提示≠通过 这条三态。卡号必须是 POO- 形态（extractCardRefs 只认
 * POO-/POL- 前缀，FIX-1 一类不会被当作卡）。
 */
function buildReconE2eRepo(opts: { historicGhostCard?: string } = {}): { repo: string; branch: string; okNotes: string; ghostNotes: string; indexTree: string; headTree: string } {
  const repo = makeTempDir('release-guard-recon-e2e-')
  const PAST = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }
  const git = (args: string[], extraEnv: Record<string, string> = {}): void => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...extraEnv } })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  }
  const commitAll = (message: string, env: Record<string, string> = {}): void => {
    git(['add', '-A'])
    git(['commit', '-m', message], env)
  }
  const train = (version: string, card: string, file: string, squashMessage?: string): void => {
    writeFileSync(join(repo, 'package.json'), `{"name":"fixture","version":"${version}"}\n`)
    commitAll(`bump to ${version}`)
    git(['checkout', '-qb', `release/pre-v${version}`])
    writeFileSync(join(repo, file), `${file} (${card})\n`)
    commitAll(`${card}: ${file} 落地`, PAST)
    git(['checkout', '-q', 'main'])
    git(['merge', '--squash', `release/pre-v${version}`])
    commitAll(squashMessage ?? `release: ${version} - train（${card}）`)
    git(['tag', `v${version}`])
  }
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.email', 'guard-test@example.invalid'])
  git(['config', 'user.name', 'guard-test'])
  mkdirSync(join(repo, 'packages/shared/src'), { recursive: true })
  writeFileSync(join(repo, 'packages/shared/package.json'), '{"name":"@polo-ai/shared","version":"0.0.0","exports":{"./index":"./src/index.ts"}}\n')
  writeFileSync(join(repo, 'packages/shared/src/index.ts'), 'export {}\n')
  mkdirSync(join(repo, '.github/workflows'), { recursive: true })
  writeFileSync(join(repo, '.github/workflows/electron-artifact-full.yml'), MINIMAL_WORKFLOW)
  writeFileSync(join(repo, '.release-lane.json'), '{"version":1,"enabled":true,"online_version":["bash","-c","echo 1.0.2"]}\n')
  writeFileSync(join(repo, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n')
  commitAll('base')
  train('1.0.1', 'POO-8001', 'feat-1.ts')
  train(
    '1.0.2',
    'POO-8002',
    'feat-2.ts',
    opts.historicGhostCard === undefined ? undefined : `release: 1.0.2 - train（POO-8002、${opts.historicGhostCard}）`,
  )
  // 当前班：squash 完、不提交（POO-593 U6 review 建议9）——与发号器真实时
  // 点同构：`git merge --squash` 不动 HEAD、不记 MERGE_HEAD，合并结果只在
  // 索引里，守卫的 write-tree 从索引取差异终点。
  writeFileSync(join(repo, 'package.json'), '{"name":"fixture","version":"1.0.3"}\n')
  commitAll('bump to 1.0.3')
  git(['checkout', '-qb', 'release/pre-v1.0.3'])
  writeFileSync(join(repo, 'feat-3.ts'), 'feat-3 (POO-8003)\n')
  commitAll('POO-8003: feat-3 落地', PAST)
  git(['checkout', '-q', 'main'])
  git(['merge', '--squash', 'release/pre-v1.0.3'])
  // 不 commitAll。夹具自证：HEAD^{tree} ≠ 索引树（write-tree 从索引取合并
  // 结果）——下方的 pass 断言因此证明对账差异终点确实来自索引而非 HEAD
  // （若取 HEAD 树，feat-3.ts 不在差异里，POO-8003 必然 missing）。
  const indexTree = spawnSync('git', ['write-tree'], { cwd: repo, encoding: 'utf8', env: process.env })
  const headTree = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repo, encoding: 'utf8', env: process.env })
  if (indexTree.status !== 0 || headTree.status !== 0) throw new Error('fixture: write-tree/rev-parse failed')
  return {
    repo,
    branch: 'release/pre-v1.0.3',
    okNotes: 'release: 1.0.3 - train（POO-8003）',
    ghostNotes: 'release: 1.0.3 - train（POO-8099）',
    indexTree: indexTree.stdout.trim(),
    headTree: headTree.stdout.trim(),
  }
}

function runGuardCliMerged(repo: string, env: Record<string, string>): { status: number; stdout: string } {
  const r = spawnSync('bun', [join(REPO_ROOT, 'scripts', 'release-content-guard.ts'), 'check', '--json'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 120_000,
  })
  return { status: r.status ?? -1, stdout: r.stdout }
}

describe('U6 集成：合并后阶段走真实对账子进程（临时 git 仓，POO-593）', () => {
  it('对账 pass：说明里的卡都在发布分支上 → 守卫绿，notes 打「通过」而非「未执行」', () => {
    const fx = buildReconE2eRepo()
    // 夹具自证（建议9）：squash 未提交，索引树 ≠ HEAD 树——下面的绿因此证
    // 明 write-tree 从索引取合并结果（取 HEAD 树则 feat-3.ts 不在差异里，
    // POO-8003 必然 missing，不可能 pass）。
    expect(fx.indexTree).not.toBe(fx.headTree)
    const r = runGuardCliMerged(fx.repo, { GIT_FLOW_RELEASE_BRANCH: fx.branch, RELEASE_NOTES: fx.okNotes })
    expect(r.status).toBe(0)
    const report = JSON.parse(r.stdout) as { red: boolean; notes: { check: string; message: string }[] }
    expect(report.red).toBe(false)
    expect(report.notes.some((n) => n.check === 'release-notes' && n.message.includes('发布说明对账：通过'))).toBe(true)
    // 从「未执行」变实：对账检查不允许再出现任何未执行占位
    expect(report.notes.some((n) => n.check === 'release-notes' && n.message.includes('未执行'))).toBe(false)
  }, 120_000)

  it('对账 fail：说明引用的卡不在发布分支 → 守卫红（GD-09 的「红」）', () => {
    const fx = buildReconE2eRepo()
    const r = runGuardCliMerged(fx.repo, { GIT_FLOW_RELEASE_BRANCH: fx.branch, RELEASE_NOTES: fx.ghostNotes })
    expect(r.status).toBe(1)
    const report = JSON.parse(r.stdout) as { red: boolean; findings: { check: string; problem: string }[] }
    expect(report.red).toBe(true)
    const finding = report.findings.find((f) => f.check === 'release-notes')
    expect(finding).toBeDefined()
    expect(finding!.problem).toContain('发布说明对账不通过')
    expect(finding!.problem).toContain('POO-8099')
  }, 120_000)

  it('对账 hint：校准回放里有被拦的历史 tag → ⚠ 提示≠通过，守卫不红', () => {
    const fx = buildReconE2eRepo({ historicGhostCard: 'POO-8098' })
    const r = runGuardCliMerged(fx.repo, { GIT_FLOW_RELEASE_BRANCH: fx.branch, RELEASE_NOTES: fx.ghostNotes })
    expect(r.status).toBe(0)
    const report = JSON.parse(r.stdout) as { red: boolean; notes: { check: string; message: string }[] }
    expect(report.red).toBe(false)
    const note = report.notes.find((n) => n.check === 'release-notes' && n.message.includes('提示≠通过'))
    expect(note).toBeDefined()
    expect(note!.message).toContain('POO-8099')
  }, 120_000)
})

describe('日志落盘卫生（建议13）', () => {
  it('对账与打包日志只落在指定 logDir，系统 tmp 不新增 release-content-guard-* 文件', () => {
    const before = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('release-content-guard-')))
    const logDir = makeTempDir('release-guard-log-hygiene-')
    // 对账：走完整 happy path（会写 notes 日志）
    runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'notes' },
      logDir,
      run: fakeNotesRun([], 0, '{"status":"pass"}'),
    })
    // 打包：走成功路径（会写 renderer 日志）
    const dir = makeTempDir('release-guard-hygiene-root-')
    mkdirSync(join(dir, 'node_modules'))
    runRendererBuild({ root: dir, run: () => ({ status: 0, stdout: '', stderr: '' }), logDir })
    const after = readdirSync(tmpdir()).filter((f) => f.startsWith('release-content-guard-'))
    expect(after.filter((f) => !before.has(f))).toEqual([])
  })
})
