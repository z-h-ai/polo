// POO-593 U0: unit tests for the release content guard and the
// validation-mode capability table.
//
// NOTE: this file's own source must never contain a line-start conflict
// marker (`<<<`/`>>>` with trailing space), because the guard's self-check
// greps the whole index — including this file. All marker content below is
// generated with String.prototype.repeat.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  it('现行工作树工作流全绿：macos 两条 signing、linux {bootstrap,full}、windows smoke，审计步覆盖两条 macos', () => {
    const doc = load(readFileSync(WORKFLOW_PATH, 'utf8'))
    const { findings, plan } = analyzeValidationModes(doc, WORKFLOW_PATH.slice(REPO_ROOT.length + 1))
    expect(findings).toEqual([])
    expect(plan!.legs.map((l) => l.modes)).toEqual([['signing'], ['signing'], ['bootstrap', 'full'], ['smoke']])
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
})

// ---------------------------------------------------------------------------
// 检查四：出口表
// ---------------------------------------------------------------------------

describe('出口表（静态条）', () => {
  it('现行 exports：96 条字面量目标全部存在（0 缺失）', () => {
    const { entries } = extractExportsEntries(readFileSync(SHARED_PKG_PATH, 'utf8'))
    const res = checkExportsStatic(entries, (treePath) => existsSync(join(REPO_ROOT, treePath)))
    expect(res.checked).toBe(96)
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
    const sources = [{ label: '94eb8c3e8', keys: exportKeysOf(gitShow('94eb8c3e8', 'packages/shared/package.json')) }]
    const resultEntries: ExportEntry[] = extractExportsEntries(gitShow('v0.117.0', 'packages/shared/package.json')).entries
    const { lost, findings } = checkExportsMerge({ sources, resultEntries, searchReferences: makeTagReferenceSearch('v0.117.0') })
    expect(lost).toHaveLength(53)
    expect(lost.map((l) => l.key)).toContain('./interceptor')
    expect(findings.length).toBeGreaterThan(0)
    expect(findings.length).toBeLessThan(53) // 未被引用的丢失键豁免
  }, 60_000)

  it('v0.123.0 相对第一父提交丢 0 键 → 绿', () => {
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
// 守卫对自身树跑绿
// ---------------------------------------------------------------------------

describe('守卫对自身树跑绿', () => {
  it('当前工作树索引：静态四查 0 命中', async () => {
    const report = await indexModeReport(REPO_ROOT, { phase: 'static' })
    expect(report.findings).toEqual([])
    expect(report.meta.exportsStaticChecked).toBe(96)
    expect(report.meta.matrixLegs).toBe(4)
    expect(report.meta.auditCoveredLegs).toBe(2)
  }, 60_000)
})

// ---------------------------------------------------------------------------
// 三态防御：检查五（渲染层打包）与检查六（发布说明对账）的可注入路径
// ---------------------------------------------------------------------------

describe('检查五：渲染层真实打包（mock run）', () => {
  it('无 node_modules：打印未执行，不红', () => {
    const dir = makeTempDir('release-guard-renderer-none-')
    const res = runRendererBuild({ root: dir })
    expect(res.finding).toBeUndefined()
    expect(res.notes[0].message).toContain('未执行')
    expect(res.notes[0].message).toContain('无依赖目录')
  })

  it('有 node_modules 且打包失败：红，全量日志落盘', () => {
    const dir = makeTempDir('release-guard-renderer-fail-')
    const logDir = makeTempDir('release-guard-renderer-log-')
    mkdirSync(join(dir, 'node_modules'))
    const run: RunFn = () => ({ status: 1, stdout: '', stderr: 'boom: renderer broke' })
    const res = runRendererBuild({ root: dir, run, logDir })
    expect(res.finding).toBeDefined()
    expect(res.finding!.problem).toContain('渲染层真实打包失败')
    expect(res.logPath).toBeDefined()
    expect(existsSync(res.logPath!)).toBe(true)
    expect(readFileSync(res.logPath!, 'utf8')).toContain('boom')
  })

  it('有 node_modules 且打包通过：不红，报日志路径', () => {
    const dir = makeTempDir('release-guard-renderer-ok-')
    mkdirSync(join(dir, 'node_modules'))
    const res = runRendererBuild({ root: dir, run: () => ({ status: 0, stdout: 'done', stderr: '' }) })
    expect(res.finding).toBeUndefined()
    expect(res.notes[0].message).toContain('通过')
  })
})

describe('检查六：发布说明对账（mock run，不真调外部脚本）', () => {
  function fakeNotesRun(captured: { cmd: string[]; env: Record<string, string> | undefined }[], notesStatus: number, notesStdout: string): RunFn {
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
      if (cmd[0] === 'bun') return { status: notesStatus, stdout: notesStdout, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  }

  function makeReconRoot(): string {
    const root = makeTempDir('release-guard-notes-')
    writeFileSync(join(root, 'package.json'), '{"name":"polo","version":"9.9.9"}\n')
    writeFileSync(join(root, '.release-lane.json'), '{"online_version":["bash","-c","echo 1.2.2"]}\n')
    return root
  }

  it('对账脚本不认识新旗标（退出非 0、输出非 JSON）→ 打印未执行，不红', () => {
    const captured: { cmd: string[]; env: Record<string, string> | undefined }[] = []
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: { RELEASE_NOTES: 'release: 9.9.9 notes' },
      run: fakeNotesRun(captured, 1, 'error: unknown option --diff-tree'),
    })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('未执行') && n.message.includes('对账脚本未升级'))).toBe(true)
    // POO-593 旗标全部传到位
    const notesCall = captured.find((c) => c.cmd[0] === 'bun')!
    expect(notesCall.cmd).toEqual([
      'bun',
      'scripts/release-notes-check.ts',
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
      '--json',
    ])
    expect(notesCall.env!.RELEASE_NOTES).toBe('release: 9.9.9 notes')
  })

  it('升级后的对账脚本拒绝（退出非 0 但输出可解析 JSON）→ 红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: {},
      run: fakeNotesRun([], 1, '{"result":"refuse","missing":["POO-1"]}'),
    })
    expect(res.finding).toBeDefined()
    expect(res.finding!.problem).toContain('发布说明对账不通过')
    expect(res.finding!.problem).toContain('POO-1')
  })

  it('升级后的对账脚本通过（退出 0 且输出 JSON）→ 不红', () => {
    const res = runNotesReconciliation({
      root: makeReconRoot(),
      releaseBranch: 'rel/branch',
      env: {},
      run: fakeNotesRun([], 0, '{"result":"pass"}'),
    })
    expect(res.finding).toBeUndefined()
    expect(res.notes.some((n) => n.message.includes('通过'))).toBe(true)
  })

  it('线上前序版本命令失败 → 未执行，不红', () => {
    const run: RunFn = (cmd) => {
      if (cmd[0] === 'bash') return { status: 1, stdout: '', stderr: 'network down' }
      return { status: 0, stdout: 'x'.repeat(40) + '\n', stderr: '' }
    }
    const res = runNotesReconciliation({ root: makeReconRoot(), releaseBranch: 'rel/branch', env: {}, run })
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
    const res = runNotesReconciliation({ root: makeReconRoot(), releaseBranch: 'rel/branch', env: {}, run })
    expect(res.finding).toBeDefined()
    expect(res.finding!.problem).toContain('write-tree')
  })
})
