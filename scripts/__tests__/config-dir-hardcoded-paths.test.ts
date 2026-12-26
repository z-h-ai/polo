/**
 * POO-551 防回归：产品源码里写死 `~/.polo-ai` 的路径必须跟随配置目录
 * （`POLO_AI_CONFIG_DIR`）。
 *
 * 断言一：任何同时出现 `homedir()` 与 `.polo-ai` 的源码行，必须也在同一行
 * 出现 `POLO_AI_CONFIG_DIR`（文件内自算的写法，见 interceptor-common.ts /
 * config-validate.ts），或所在文件在下面的显式白名单里（定义处、有意保留的
 * 旧凭据位置）。
 *
 * 断言二：`packages/shared/src/interceptor-common.ts` 的 import 只能来自
 * `node:` 内置模块——该文件在构建时被整文件拷贝（scripts/build/common.ts）
 * 到运行时目录单独运行，新增相对导入会破坏拷贝后的运行。
 */
import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

/** 本文件在 scripts/__tests__/ 下，仓库根是上两级；不依赖当前工作目录。 */
const REPO_ROOT = join(import.meta.dir, '..', '..')

/** 允许出现「homedir() + .polo-ai 同行」且同行无 POLO_AI_CONFIG_DIR 的文件，以及该文件必须仍能找到的片段。 */
const WHITELIST: Record<string, string> = {
  // 配置目录的唯一定义处。
  'packages/shared/src/config/paths.ts':
    'process.env.POLO_AI_CONFIG_DIR || join(homedir(), \'.polo-ai\')',
  // 迁移前的旧凭据位置默认值，有意不跟随配置目录；靠这个标记注释说明理由。
  'packages/shared/src/credentials/backends/secure-storage.ts':
    'POO-551: intentional legacy location',
}

/** 整文件拷贝后单独运行的模块，只允许 node: 内置导入。 */
const STANDALONE_COPY_MODULES = [
  'packages/shared/src/interceptor-common.ts',
]

/**
 * 去掉块注释与行注释（跟随 no-interceptor-import-in-host.test.ts 的写法，
 * 行注释扫描带字符串状态，避免把字符串里的 `https://` 当成注释起点）。
 */
function stripBlockComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ')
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

/**
 * 收集 import 语句引用的模块说明符（静态 import…from、副作用 import、动态
 * import()、require）。只统计真正的 import 语句：注释先剥掉，`export … from`
 * 的 re-export 不算（interceptor-common.ts 对 pi-context-registry.ts 的既有
 * re-export 是既定公开面，不属本守卫范围）。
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
  ]
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      specifiers.add(match[1]!)
    }
  }
  return specifiers
}

function listProductSources(): string[] {
  const run = Bun.spawnSync(
    [
      'git',
      'ls-files',
      'apps/electron/src/**/*.ts',
      'apps/electron/src/**/*.tsx',
      'apps/cli/src/**/*.ts',
      'packages/*/src/**/*.ts',
      'packages/*/src/**/*.tsx',
    ],
    { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
  )
  if (run.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${run.stderr.toString()}`)
  }
  return run
    .stdout
    .toString()
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    // 剔除测试文件与 __tests__ 目录。
    .filter(path => !path.includes('/__tests__/') && !path.includes('.test.') && !path.includes('.isolated.'))
}

describe('config dir hardcoded paths (POO-551)', () => {
  it('产品源码里 homedir() 与 .polo-ai 同行的行，必须跟随 POLO_AI_CONFIG_DIR 或在白名单里', async () => {
    const violations: string[] = []

    for (const path of listProductSources()) {
      const content = await Bun.file(join(REPO_ROOT, path)).text()
      const lines = content.split('\n')
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!
        if (!line.includes('homedir()') || !line.includes('.polo-ai')) {
          continue
        }
        if (line.includes('POLO_AI_CONFIG_DIR')) {
          continue
        }
        if (path in WHITELIST) {
          continue
        }
        violations.push(`${path}:${index + 1}:${line.trim()}`)
      }
    }

    expect(
      violations,
      [
        '以下产品源码行写死 ~/.polo-ai（homedir() + .polo-ai 同行且未跟随配置目录）:',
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

  it('整文件拷贝单独运行的模块（interceptor-common.ts）只允许 node: 内置导入', async () => {
    for (const path of STANDALONE_COPY_MODULES) {
      const content = await Bun.file(join(REPO_ROOT, path)).text()
      const specifiers = collectImportSpecifiers(content)
      const nonNode = [...specifiers].filter(specifier => !specifier.startsWith('node:'))
      expect(
        nonNode,
        `${path} 的 import 语句只能来自 node: 内置模块（本文件被整文件拷贝单独运行，不能新增相对导入），发现：${nonNode.join(', ')}`,
      ).toEqual([])
    }
  })

  it('node-only 守卫能抓到真实 import 语句，不误报注释与既有的 re-export', () => {
    // 应被抓到的形式：静态、多行、副作用、动态、require。
    for (const sample of [
      `import { CONFIG_DIR } from './config/paths';`,
      `import {\n  a,\n  b,\n} from './config/paths';`,
      `import './config/paths';`,
      `const m = await import('./config/paths');`,
      `const m = require('./config/paths');`,
    ]) {
      const flagged = [...collectImportSpecifiers(sample)].some(specifier => !specifier.startsWith('node:'))
      expect(flagged, `守卫没有抓到示例：${sample}`).toBe(true)
    }
    // 不应被抓到的形式：注释里的提及、export ... from（既有 re-export 面，
    // 见 interceptor-common.ts 对 pi-context-registry.ts 的既有 re-export）。
    for (const sample of [
      `// 借鉴 import { x } from './config/paths' 的写法`,
      `/* import x from './config/paths' — removed */`,
      `export { x } from './config/paths';`,
    ]) {
      const flagged = [...collectImportSpecifiers(sample)].some(specifier => !specifier.startsWith('node:'))
      expect(flagged, `守卫误报了示例：${sample}`).toBe(false)
    }
  })
})
