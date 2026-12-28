/**
 * POO-551 防回归：产品源码里写死 `~/.polo-ai` 的路径必须跟随配置目录
 * （`POLO_AI_CONFIG_DIR`）。
 *
 * 断言一（按语句）：剥掉注释后按语句扫描（多行的括号调用合并成一条语句），
 * 带标记的语句必须属于以下之一——同一语句里出现 `POLO_AI_CONFIG_DIR`
 * （文件内自算的写法，见 interceptor-common.ts / config-validate.ts），或所在
 * 文件在显式白名单里（定义处、有意保留的旧凭据位置）。要抓的三种写死形态：
 *   1. `homedir()` 与 `.polo-ai` 同语句（含跨行 `join(homedir(), '.polo-ai', …)`）；
 *   2. 模板串 `${homeDir}/.polo-ai/…`；
 *   3. `process.env.HOME` / `process.env.USERPROFILE` 与 `.polo-ai` 同语句。
 *
 * 断言二：整文件拷贝单独运行的模块（interceptor-common.ts）的运行时导入只能
 * 来自 `node:` 内置——该文件在构建时被整文件拷贝（scripts/build/common.ts）
 * 到运行时目录单独运行、也打成 dist/interceptor.cjs。静态 import、副作用
 * import、动态 import()、require、值再导出（`export { x } from '…'`）都算
 * 运行时导入；`export type … from` 不算。基线既有的对 ./pi-context-registry.ts
 * 的值再导出在放行清单里，且放行要求片段仍在文件里（片段没了提示删放行）。
 *
 * 已知盲区：正则字面量与字符串里的注释符不参与词法，切分器可能把这些片段误读
 * 成字符串/注释；兜底是「剥注释后的源码含 `.polo-ai` 却没有一条语句含它」时
 * 让该文件的扫描失败并给出文件名（见 splitFileStatements），不做正则字面量的
 * 完整解析。
 */
import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

/** 本文件在 scripts/__tests__/ 下，仓库根是上两级；不依赖当前工作目录。 */
const REPO_ROOT = join(import.meta.dir, '..', '..')

/** 允许出现写死 `.polo-ai` 且语句内无 POLO_AI_CONFIG_DIR 的文件，以及该文件必须仍能找到的片段。 */
const WHITELIST: Record<string, string> = {
  // 配置目录的唯一定义处。
  'packages/shared/src/config/paths.ts':
    'process.env.POLO_AI_CONFIG_DIR || join(homedir(), \'.polo-ai\')',
  // 迁移前的旧凭据位置默认值，有意不跟随配置目录；靠这个标记注释说明理由。
  'packages/shared/src/credentials/backends/secure-storage.ts':
    'POO-551: intentional legacy location',
  // POO-579 U1：真实配置目录守卫自身要与 paths.ts 同规则算出「真实默认目录」
  // （realpath 归一化比对与放行留痕都用它）；判定与留痕函数集中在这一处。
  'packages/shared/src/config/real-config-guard.ts':
    'join(homedir(), \'.polo-ai\')',
}

/** 整文件拷贝后单独运行的模块，运行时导入只允许 node: 内置。 */
const STANDALONE_COPY_MODULES = [
  'packages/shared/src/interceptor-common.ts',
]

/**
 * 整文件拷贝模块的基线既有值再导出放行：文件 → 被放行的说明符 → 必须仍能在
 * 文件里找到的片段（片段没了说明再导出已删，提示删掉这条放行）。
 */
const STANDALONE_COPY_ALLOWED_REEXPORTS: Record<string, Record<string, string>> = {
  'packages/shared/src/interceptor-common.ts': {
    './pi-context-registry.ts': 'export {\n  setActiveSessionTools,',
  },
}

/**
 * 去掉块注释与行注释（跟随 no-interceptor-import-in-host.test.ts 的写法，
 * 行注释扫描带字符串状态，避免把字符串里的 `https://` 当成注释起点）。
 *
 * 两者都必须保留换行：块注释把非换行字符替换成空格（总长度一比一，偏移不
 * 漂移）；行注释逐字符扫描、跳过内容时换行照原样落进结果。剥注释后算出的
 * 行号因此与真实文件一致——POO-551 复审实测：把多行块注释换成一个空格会让
 * 之后的违规行号整体前移。
 */
function stripBlockComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
}

function stripLineComments(text: string): string {
  let result = ''
  let i = 0
  let state: 'none' | 'single' | 'double' | 'template' = 'none'
  while (i < text.length) {
    const ch = text[i]!
    if (state === 'none' && ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '\\' && state !== 'none') {
      result += ch + (text[i + 1] ?? '')
      i += 2
      continue
    }
    if (state === 'none' && ch === "'") state = 'single'
    else if (state === 'none' && ch === '"') state = 'double'
    else if (state === 'none' && ch === '`') state = 'template'
    else if (state === 'single' && ch === "'") state = 'none'
    else if (state === 'double' && ch === '"') state = 'none'
    else if (state === 'template' && ch === '`') state = 'none'
    result += ch
    i++
  }
  return result
}

type ScanFrameMode = 'code' | 'single' | 'double' | 'template'

interface ScanFrame {
  mode: ScanFrameMode
  /** `${` 插值进入 code 帧时的括号深度；插值闭合的 `}` 靠它识别。 */
  depthAtEntry?: number
  /** 该 code 帧内的花括号配对深度（不参与断句，只为识别插值闭合）。 */
  braceDepth: number
}

interface ScannedStatement {
  text: string
  /** 语句在「剥掉注释后的源码」里的起始偏移，用于换算行号。 */
  start: number
}

/**
 * 把剥掉注释的源码切成语句。跨行的括号调用（多行 join(…)）合并成一条；字符串
 * 与模板串（含 `${}` 插值、嵌套）内部的分号、换行、引号不参与切分。花括号不
 * 参与断句深度——函数体与对象字面量按行断句，避免把整个函数体并成一条语句。
 */
function splitStatements(cleaned: string): ScannedStatement[] {
  const statements: ScannedStatement[] = []
  const frames: ScanFrame[] = [{ mode: 'code', braceDepth: 0 }]
  const parts: string[] = []
  let depth = 0
  let statementStart = 0
  let i = 0

  const append = (text = ''): void => { parts.push(text) }
  const pushStatement = (): void => {
    const text = parts.join('').trim()
    if (text.length > 0) statements.push({ text, start: statementStart })
    statementStart = i + 1
    parts.length = 0
  }

  while (i < cleaned.length) {
    const ch = cleaned[i]!
    const top = frames[frames.length - 1]!
    if (top.mode === 'code') {
      if (ch === "'") { frames.push({ mode: 'single', braceDepth: 0 }); append(ch); i++; continue }
      if (ch === '"') { frames.push({ mode: 'double', braceDepth: 0 }); append(ch); i++; continue }
      if (ch === '`') { frames.push({ mode: 'template', braceDepth: 0 }); append(ch); i++; continue }
      if (ch === '(' || ch === '[') { depth++; append(ch); i++; continue }
      if (ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); append(ch); i++; continue }
      if (ch === '{') { top.braceDepth++; append(ch); i++; continue }
      if (ch === '}') {
        // 插值闭合：该帧是 `${` 进来的且帧内花括号已配平 → 弹回模板层。
        if (top.depthAtEntry !== undefined && top.braceDepth === 0) {
          frames.pop()
        } else if (top.braceDepth > 0) {
          top.braceDepth--
        }
        append(ch)
        i++
        continue
      }
      if ((ch === ';' || ch === '\n' || ch === '\r') && depth === 0 && frames.length === 1) {
        pushStatement()
        i++
        continue
      }
      append(ch)
      i++
      continue
    }
    if (top.mode === 'template' && ch === '$' && cleaned[i + 1] === '{') {
      frames.push({ mode: 'code', depthAtEntry: depth, braceDepth: 0 })
      append('${')
      i += 2
      continue
    }
    if (
      (top.mode === 'single' && ch === "'")
      || (top.mode === 'double' && ch === '"')
      || (top.mode === 'template' && ch === '`')
    ) {
      frames.pop()
      append(ch)
      i++
      continue
    }
    if (ch === '\\') {
      // 字符串/模板里的转义：原样保留两个字符。
      append(ch + (cleaned[i + 1] ?? ''))
      i += 2
      continue
    }
    append(ch)
    i++
  }
  pushStatement()
  return statements
}

/** 语句里出现的三种写死形态标记（无则返回空数组）。 */
function hardcodedPathMarkers(statement: string): string[] {
  const markers: string[] = []
  if (/\bhomedir\s*\(\s*\)/.test(statement) && statement.includes('.polo-ai')) {
    markers.push('homedir() 与 .polo-ai 同语句')
  }
  if (/\$\{[^}]*\}\s*\/?\s*\.polo-ai/.test(statement)) {
    markers.push('模板串 ${…}/.polo-ai')
  }
  if (/\bprocess\.env\.(?:HOME|USERPROFILE)\b/.test(statement) && statement.includes('.polo-ai')) {
    markers.push('process.env.HOME/USERPROFILE 与 .polo-ai 同语句')
  }
  return markers
}

/** 带豁免的判定：语句里有 POLO_AI_CONFIG_DIR（文件内自算）不flag。 */
function flaggedMarkers(statement: string): string[] {
  if (!statement.includes('.polo-ai')) return []
  if (statement.includes('POLO_AI_CONFIG_DIR')) return []
  return hardcodedPathMarkers(statement)
}

/**
 * 收集运行时导入引用的模块说明符：静态 import…from、副作用 import、动态
 * import()、require、值再导出（export { x } from '…'、export * from '…'）。
 * `export type … from` 只是类型层面的转发，不算运行时导入。注释先剥掉。
 */
function collectImportSpecifiers(source: string): Set<string> {
  const cleaned = stripLineComments(stripBlockComments(source))
    .replace(/\s+/g, ' ')
  const specifiers = new Set<string>()
  const patterns = [
    // import ... from 'x'（含多行收尾；惰性到首个 from，分号隔离语句）
    /\bimport\s+[^;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    // import 'x' 副作用导入
    /\bimport\s*['"]([^'"]+)['"]/g,
    // import('x')
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    // require('x')
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    // export { … } from 'x' / export * from 'x' —— 值再导出也算运行时导入；
    // export type … from 由负向先行排除。
    /\bexport\s+(?!\btype\b)[^;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  ]
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      specifiers.add(match[1]!)
    }
  }
  return specifiers
}

// 产品源码扫描范围：apps/electron/src、apps/cli/src 与各 package 的 src 下的
// .ts/.tsx（剔除测试文件与 __tests__ 目录）。按路径正则筛选，不用 pathspec
// 通配符（`src/**/*.ts` 在 git 里匹配不到 src 直属文件，POO-551 实测）。
// `--cached --others --exclude-standard`：已跟踪文件之外，未跟踪的新文件也
// 要扫到——定向门禁（run-directed-tests.ts）把未跟踪文件算作改动，守卫漏掉
// 它们就是漏掉本轮改动。`--exclude-standard` 走标准忽略规则（根 .gitignore
// 覆盖 node_modules/、dist/），构建产物不会进清单。
// 说明用行注释承载：这段文字里的 `*/` 会提前终止块注释。
function listProductSources(): string[] {
  const run = Bun.spawnSync(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard', 'apps/electron/src', 'apps/cli/src', 'packages'],
    { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
  )
  if (run.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${run.stderr.toString()}`)
  }
  const productSourcePattern = /^(apps\/(electron|cli)\/src|packages\/[^/]+\/src)\/.*\.(ts|tsx)$/
  return run
    .stdout
    .toString()
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .filter(path => productSourcePattern.test(path))
    // 剔除测试文件与 __tests__ 目录。
    .filter(path => !path.includes('/__tests__/') && !path.includes('.test.') && !path.includes('.isolated.'))
}

/**
 * 剥注释 + 切语句的低成本兜底（POO-551 复审）：文件剥注释后的源码里有
 * `.polo-ai`、切出来的语句却一条都不含它——说明切分器被已知盲区（正则字面量、
 * 字符串里的注释符等）带偏，把片段吞进了某条伪字符串里，违规会被静默漏掉。
 * 这种情况直接抛错，让该文件的扫描失败；调用方附上文件名。不做正则字面量的
 * 完整解析。
 */
function splitFileStatements(path: string, content: string): { cleaned: string; statements: ScannedStatement[] } {
  const cleaned = stripLineComments(stripBlockComments(content))
  const statements = splitStatements(cleaned)
  if (cleaned.includes('.polo-ai') && !statements.some(statement => statement.text.includes('.polo-ai'))) {
    throw new Error('切分器遇到不认识的结构：剥注释后的源码含 `.polo-ai`，但没有一条语句含它（片段被词法盲区吞进伪字符串，违规会被静默漏掉）')
  }
  return { cleaned, statements }
}

describe('config dir hardcoded paths (POO-551)', () => {
  it('扫描面非空：文件清单、语句流与 .polo-ai 样本都必须真的被看到', async () => {
    const files = listProductSources()
    expect(files.length, 'git ls-files 扫描清单为空——守卫没有扫描任何东西').toBeGreaterThan(0)

    const splitFailures: string[] = []
    let statementCount = 0
    let poloAiStatementCount = 0
    for (const path of files) {
      const content = await Bun.file(join(REPO_ROOT, path)).text()
      let statements: ScannedStatement[]
      try {
        statements = splitFileStatements(path, content).statements
      } catch (error) {
        splitFailures.push(`${path}: ${(error as Error).message}`)
        continue
      }
      for (const statement of statements) {
        statementCount++
        if (statement.text.includes('.polo-ai')) poloAiStatementCount++
      }
    }
    expect(
      splitFailures,
      ['以下文件的语句切分失败（切分器遇到不认识的结构，扫描被跳过即静默漏扫）:', ...splitFailures].join('\n'),
    ).toEqual([])
    expect(statementCount, '剥注释后的语句流为空——语句切分或文件读取坏了').toBeGreaterThan(0)
    expect(
      poloAiStatementCount,
      '整个产品树里没有任何含 .polo-ai 的语句被看到——至少 config/paths.ts 的定义处应该出现；扫描面静默失效',
    ).toBeGreaterThan(0)
  })

  it('产品源码里写死 .polo-ai 的语句，必须跟随 POLO_AI_CONFIG_DIR 或在白名单里', async () => {
    const violations: string[] = []

    for (const path of listProductSources()) {
      const content = await Bun.file(join(REPO_ROOT, path)).text()
      let cleaned: string
      let statements: ScannedStatement[]
      try {
        const scanned = splitFileStatements(path, content)
        cleaned = scanned.cleaned
        statements = scanned.statements
      } catch (error) {
        violations.push(`${path}: ${(error as Error).message}`)
        continue
      }
      for (const statement of statements) {
        const markers = flaggedMarkers(statement.text)
        if (markers.length === 0) continue
        if (path in WHITELIST) continue
        const markerOffset = cleaned.indexOf('.polo-ai', statement.start)
        const line = markerOffset >= 0 ? cleaned.slice(0, markerOffset).split('\n').length : 1
        violations.push(`${path}:${line}: [${markers.join('; ')}] ${statement.text.slice(0, 200)}`)
      }
    }

    expect(
      violations,
      [
        '以下产品源码语句写死 ~/.polo-ai（homedir()/模板串插值/process.env.HOME·USERPROFILE 与 .polo-ai 同语句，且未跟随配置目录）:',
        ...violations,
        '修法：改用 @polo-ai/shared/config/paths 的 CONFIG_DIR（或整文件拷贝的模块在文件内自算）；',
        '确属有意写死的，把文件加进本测试的 WHITELIST 并给出说明片段。',
      ].join('\n'),
    ).toEqual([])
  })

  it('白名单条目在对应文件里仍能找到声明的片段，否则请删掉这条白名单', async () => {
    for (const [path, fragment] of Object.entries(WHITELIST)) {
      const content = await Bun.file(join(REPO_ROOT, path)).text()
      expect(
        content.includes(fragment),
        `白名单条目失效：${path} 里找不到片段「${fragment}」。若该文件已不再写死 ~/.polo-ai，请删掉这条白名单。`,
      ).toBe(true)
    }
  })

  it('语句级规则能抓到三种写死形态（含跨行），自算写法与无标记语句不误报', () => {
    // 应被抓到的三种形态。
    for (const sample of [
      `const p = join(homedir(), '.polo-ai', 'workspaces')`,
      `const p = path.join(process.env.HOME!, '.polo-ai/tool-icons')`,
      `const p = process.env.USERPROFILE + '/.polo-ai'`,
    ]) {
      expect(flaggedMarkers(sample), `守卫没有抓到示例：${sample}`).not.toEqual([])
    }
    // 模板串形态与跨行形态走「剥注释 → 切语句」的完整链路自检。
    const templateSample = 'const p = `${homeDir}/.polo-ai/workspaces/${slug}`'
    expect(flaggedMarkers(templateSample)).toContain('模板串 ${…}/.polo-ai')

    const crossLineSample = [
      'const p = join(',
      "  homedir(),",
      "  '.polo-ai',",
      "  'workspaces',",
      ')',
    ].join('\n')
    const merged = splitStatements(stripLineComments(stripBlockComments(crossLineSample)))
    expect(merged).toHaveLength(1)
    expect(flaggedMarkers(merged[0]!.text), '跨行 join(homedir(), .polo-ai) 没有被抓到').not.toEqual([])

    // 不应被抓到的形式：自算写法（同语句有 POLO_AI_CONFIG_DIR）、无标记的提及。
    for (const sample of [
      `const CONFIG_DIR = process.env.POLO_AI_CONFIG_DIR || join(homedir(), '.polo-ai')`,
      `const marker = '.polo-ai'`,
      `const realPoloAi = join(homedir(), '.polo-acceptance')`,
    ]) {
      expect(flaggedMarkers(sample), `守卫误报了示例：${sample}`).toEqual([])
    }
    // 注释整句剥掉后根本不进语句流（注释里的提及不算）。
    const commentOnly = splitStatements(stripLineComments(stripBlockComments("// join(homedir(), '.polo-ai')\nconst ok = 1")))
    expect(commentOnly.some(s => s.text.includes('.polo-ai'))).toBe(false)
    expect(commentOnly.flatMap(s => flaggedMarkers(s.text))).toEqual([])
  })

  it('剥注释保留换行：块注释之后的违规行号不被前移（与真实文件行号一致）', () => {
    const sample = [
      '/**',
      ' * 文件头块注释，',
      ' * 足足三行。',
      ' */',
      "const ok = 1 // 行注释也保留换行",
      '/* 中间的块注释',
      '   跨两行 */',
      "const p = join(homedir(), '.polo-ai', 'workspaces')",
    ].join('\n')
    const cleaned = stripLineComments(stripBlockComments(sample))
    // 块注释内容换成空格、换行原样保留；行注释内容删掉但换行也保留——
    // 两者都不改变换行数，行号换算与真实文件一致。
    expect(cleaned.split('\n')).toHaveLength(sample.split('\n').length)
    const statement = splitStatements(cleaned).find(s => s.text.includes('.polo-ai'))
    expect(statement).toBeDefined()
    // 与违规扫描同一套行号换算。
    const markerOffset = cleaned.indexOf('.polo-ai', statement!.start)
    const line = cleaned.slice(0, markerOffset).split('\n').length
    // 违规在真实第 8 行：多行块注释（第 1–3、6–7 行）没有让行号前移。
    expect(line).toBe(8)
    expect(sample.split('\n')[line - 1]).toContain(".polo-ai")
  })

  it('整文件拷贝单独运行的模块（interceptor-common.ts）运行时导入只允许 node: 内置与放行清单', async () => {
    for (const path of STANDALONE_COPY_MODULES) {
      const content = await Bun.file(join(REPO_ROOT, path)).text()
      const specifiers = collectImportSpecifiers(content)
      const allowed = STANDALONE_COPY_ALLOWED_REEXPORTS[path] ?? {}
      const nonNode = [...specifiers].filter(specifier => !specifier.startsWith('node:') && !(specifier in allowed))
      expect(
        nonNode,
        `${path} 的运行时导入只能来自 node: 内置模块（本文件被整文件拷贝单独运行，不能新增相对导入；动态 import()、require 与值再导出 export…from 都算，export type…from 不算），发现：${nonNode.join(', ')}`,
      ).toEqual([])
    }
  })

  it('放行清单条目在对应文件里仍能找到声明的片段，否则请删掉这条放行', async () => {
    for (const [path, allowed] of Object.entries(STANDALONE_COPY_ALLOWED_REEXPORTS)) {
      const content = await Bun.file(join(REPO_ROOT, path)).text()
      for (const [specifier, fragment] of Object.entries(allowed)) {
        expect(
          content.includes(fragment),
          `放行条目失效：${path} 里找不到片段「${JSON.stringify(fragment)}」（说明符 ${specifier}）。若该再导出已删，请删掉这条放行；若只是片段写法变了，更新片段。`,
        ).toBe(true)
      }
    }
  })

  it('node-only 守卫能抓到真实运行时导入（含值再导出），不误报注释与 export type', () => {
    // 应被抓到的形式：静态、多行、副作用、动态、require、值再导出。
    for (const sample of [
      `import { CONFIG_DIR } from './config/paths';`,
      `import {\n  a,\n  b,\n} from './config/paths';`,
      `import './config/paths';`,
      `const m = await import('./config/paths');`,
      `const m = require('./config/paths');`,
      `export { x } from './config/paths';`,
      `export {\n  x,\n} from './config/paths';`,
      `export * from './config/paths';`,
    ]) {
      const flagged = [...collectImportSpecifiers(sample)].some(specifier => !specifier.startsWith('node:'))
      expect(flagged, `守卫没有抓到示例：${sample}`).toBe(true)
    }
    // 不应被抓到的形式：注释里的提及、export type … from（类型层面的转发）。
    for (const sample of [
      `// 借鉴 import { x } from './config/paths' 的写法`,
      `/* import x from './config/paths' — removed */`,
      `export type { x } from './config/paths';`,
      `export type {\n  x,\n} from './config/paths';`,
    ]) {
      const flagged = [...collectImportSpecifiers(sample)].some(specifier => !specifier.startsWith('node:'))
      expect(flagged, `守卫误报了示例：${sample}`).toBe(false)
    }
  })
})
